'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('api', {
  getData: () => ipcRenderer.invoke('get-data'),
  updateNow: () => ipcRenderer.invoke('update-now'),
  saveAlerts: text => ipcRenderer.invoke('save-alerts', text),
  saveTracked: list => ipcRenderer.invoke('save-tracked', list),
  saveSettings: obj => ipcRenderer.invoke('save-settings', obj),
  pickFolder: () => ipcRenderer.invoke('pick-folder'),
  houses: region => ipcRenderer.invoke('houses', region),
  testAlert: () => ipcRenderer.invoke('test-alert'),
  setStartup: on => ipcRenderer.invoke('set-startup', on),
  openFolder: () => ipcRenderer.invoke('open-folder'),
  checkUpdates: () => ipcRenderer.invoke('check-updates'),
  updateState: () => ipcRenderer.invoke('update-state'),
  onUpdateState: fn => ipcRenderer.on('update-state', (e, s) => fn(s)),
  onStatus: fn => ipcRenderer.on('status', (e, s) => fn(s)),
  onUpdated: fn => ipcRenderer.on('updated', (e, r) => fn(r)),
  onOpenItem: fn => ipcRenderer.on('open-item', (e, id) => fn(id)),
  blizzardGet: () => ipcRenderer.invoke('blizzard-get'),
  blizzardSave: creds => ipcRenderer.invoke('blizzard-save', creds),
  blizzardClear: () => ipcRenderer.invoke('blizzard-clear')
});
