const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ddsreel', {
  loadFolder: (folderPath) => ipcRenderer.invoke('dds:loadFolder', folderPath),
  exportMp4: (frames, fps, rotate) => ipcRenderer.invoke('dds:exportMp4', frames, fps, rotate),
  exportGif: (frames, fps, rotate) => ipcRenderer.invoke('dds:exportGif', frames, fps, rotate),
});
