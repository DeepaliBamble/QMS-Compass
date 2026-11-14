'use strict';
// Launcher-only bridge.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('qms', Object.freeze({
  listModules: () => ipcRenderer.invoke('modules:list'),
  openModule: (id) => ipcRenderer.invoke('modules:open', String(id)),
  eraseAllData: () => ipcRenderer.invoke('data:erase'),
  appInfo: () => ipcRenderer.invoke('app:info'),

  licenseStatus: () => ipcRenderer.invoke('license:status'),
  activate: (key) => ipcRenderer.invoke('license:activate', String(key)),
  checkLicense: () => ipcRenderer.invoke('license:sync'),
  changeDevice: (form) => ipcRenderer.invoke('license:reset', {
    licenseKey: String(form?.licenseKey ?? ''), userId: String(form?.userId ?? ''), email: String(form?.email ?? ''),
  }),
  onLicenseChanged: (fn) => {
    const listener = (_e, status) => fn(status);
    ipcRenderer.on('license:changed', listener);
    return () => ipcRenderer.removeListener('license:changed', listener);
  },

  aiSettings: () => ipcRenderer.invoke('ai:settings'),
  setApiKey: (key) => ipcRenderer.invoke('ai:setKey', String(key)),
  clearApiKey: () => ipcRenderer.invoke('ai:clearKey'),
  setModel: (model) => ipcRenderer.invoke('ai:setModel', String(model)),
}));
