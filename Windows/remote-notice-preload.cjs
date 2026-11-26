'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('remoteNotice', {
  dismiss: () => ipcRenderer.send('capture:dismiss-notice'),
  stop: () => ipcRenderer.send('capture:stop-from-notice'),
});
