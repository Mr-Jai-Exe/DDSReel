const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const path = require('path');
const decode = require('./main/decode');
const encode = require('./main/encode');

ipcMain.handle('dds:loadFolder', async (event, folderPath) => {
  try {
    return await decode.loadFolder(folderPath);
  } catch (err) {
    console.error('dds:loadFolder error:', err);
    return { ok: false, frames: [], errors: [], error: err.message };
  }
});

ipcMain.handle('dds:exportMp4', async (event, frames, fps, rotate) => {
  try {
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

    return await encode.exportMp4(frames, fps, filePath, rotate);
  } catch (err) {
    console.error('dds:exportMp4 error:', err);
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('dds:exportGif', async (event, frames, fps, rotate) => {
  try {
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

    return await encode.exportGif(frames, fps, filePath, rotate);
  } catch (err) {
    console.error('dds:exportGif error:', err);
    return { ok: false, error: err.message };
  }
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

app.on('will-quit', () => {
  decode.cleanupTempDirs();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
