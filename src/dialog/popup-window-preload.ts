// Expose only state updates and the person's actions to the address bar of a small page window.
import { contextBridge, ipcRenderer } from 'electron';
import type { IpcEventChannel, IpcSendChannel } from '../shared/ipc-channels';

const EVENT: IpcEventChannel = 'lair:popup-window';
const ACT: IpcSendChannel = 'lair:popup-window-act';

contextBridge.exposeInMainWorld('lairPopup', {
  onState: (listener: (state: unknown) => void): void => { ipcRenderer.on(EVENT, (_event, state: unknown) => listener(state)); },
  act: (value: unknown): void => { ipcRenderer.send(ACT, value); },
});
