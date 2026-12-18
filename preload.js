const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ddsreel', {
  invokeReady: () => ipcRenderer.invoke('app:ready'),
  loadFolder: (folderPath) => ipcRenderer.invoke('dds:loadFolder', folderPath),
});