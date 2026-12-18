const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('ddsreel', {
  loadFolder: (folderPath) => ipcRenderer.invoke('dds:loadFolder', folderPath),
  exportMp4: (frames, fps, rotate) => ipcRenderer.invoke('dds:exportMp4', frames, fps, rotate),
  exportGif: (frames, fps, rotate) => ipcRenderer.invoke('dds:exportGif', frames, fps, rotate),
  // Folder-drop support (fix I1): Electron >= 32 removed File.path from
  // dropped files, so the renderer cannot resolve a drop on its own.
  // webUtils.getPathForFile is the supported bridge-safe alternative.
  getPathForFile: (file) => webUtils.getPathForFile(file),
});
