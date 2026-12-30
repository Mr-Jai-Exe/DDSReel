const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('ddsreel', {
  loadFolder: (folderPath) => ipcRenderer.invoke('dds:loadFolder', folderPath),
  // Native folder picker for the Browse… button (no args cross the bridge).
  selectFolder: () => ipcRenderer.invoke('dds:selectFolder'),
  exportMp4: (frames, fps, rotate) => ipcRenderer.invoke('dds:exportMp4', frames, fps, rotate),
  exportGif: (frames, fps, rotate) => ipcRenderer.invoke('dds:exportGif', frames, fps, rotate),
  // Folder-drop support (fix I1): Electron >= 32 removed File.path from
  // dropped files, so the renderer cannot resolve a drop on its own.
  // webUtils.getPathForFile is the supported bridge-safe alternative.
  getPathForFile: (file) => webUtils.getPathForFile(file),
});
