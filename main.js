const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const path = require('path');
const decode = require('./main/decode');
const encode = require('./main/encode');

ipcMain.handle('app:ready', () => ({ ok: true }));

ipcMain.handle('dds:loadFolder', async (event, folderPath) => {
  try {
    const frames = await decode.loadFolder(folderPath);
    return { ok: true, frames };
  } catch (err) {
    console.error('dds:loadFolder error:', err);
    return { ok: false, frames: [], error: err.message };
  }
});

ipcMain.handle('dds:exportMp4', async (event, frames, fps) => {
  const { filePath } = await dialog.showSaveDialog({
    defaultPath: 'export.mp4',
    filters: [
      { name: 'MP4 Video', extensions: ['mp4'] },
      { name: 'All Files', extensions: ['*'] }
    ],
    properties: ['showOverwriteConfirmation']
  });

  if (!filePath) {
    return { ok: false, error: 'User cancelled save dialog' };
  }

  const result = await encode.exportMp4(frames, fps, filePath);
  return result;
});

ipcMain.handle('dds:exportGif', async (event, frames, fps) => {
  const { filePath } = await dialog.showSaveDialog({
    defaultPath: 'export.gif',
    filters: [
      { name: 'GIF Animation', extensions: ['gif'] },
      { name: 'All Files', extensions: ['*'] }
    ],
    properties: ['showOverwriteConfirmation']
  });

  if (!filePath) {
    return { ok: false, error: 'User cancelled save dialog' };
  }

  const result = await encode.exportGif(frames, fps, filePath);
  return result;
});

function createWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    title: 'DDSReel',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
    },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});