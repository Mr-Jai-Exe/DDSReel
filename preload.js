const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ddsreel', {
  invokeReady: () => ipcRenderer.invoke('app:ready'),
  loadFolder: (folderPath) => ipcRenderer.invoke('dds:loadFolder', folderPath),
  exportMp4: (frames, fps) => ipcRenderer.invoke('dds:exportMp4', frames, fps),
  exportGif: (frames, fps) => ipcRenderer.invoke('dds:exportGif', frames, fps),
});