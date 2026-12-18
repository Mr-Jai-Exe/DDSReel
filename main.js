const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const decode = require('./main/decode');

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