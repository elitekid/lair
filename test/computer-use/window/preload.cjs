const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('contract', {
  report: value => ipcRenderer.send('contract:report', value),
});
