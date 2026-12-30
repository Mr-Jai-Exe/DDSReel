const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const path = require('path');
const decode = require('./main/decode');
const encode = require('./main/encode');
const { validateFrameList } = require('./main/validate');

// ============================================================================
// IPC hardening
// ============================================================================
// The renderer is untrusted input: any XSS in the renderer, a compromised
// dependency, or a stray call can invoke these handlers. The handlers below
// therefore (a) verify the sender is one of this app's own windows,
// (b) coerce and range-check every argument, and
// (c) never pass renderer-controlled strings to the shell or filtergraph.

const ALLOWED_ROTATIONS = [0, 90, 180, 270];

/** True when the IPC call originates from one of this app's own webContents. */
function isTrustedSender(event) {
  const wc = event && event.sender;
  if (!wc || wc.isDestroyed()) return false;
  return BrowserWindow.getAllWindows().some(win => win.webContents.id === wc.id);
}

/** Accept only finite numbers; NaN/Infinity/strings become the fallback. */
function sanitizeNumber(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  if (n < min || n > max) return fallback;
  return n;
}

function rejectIfUntrusted(event) {
  if (!isTrustedSender(event)) {
    throw new Error('IPC call rejected: sender is not a trusted app window.');
  }
}

ipcMain.handle('dds:loadFolder', async (event, folderPath) => {
  try {
    rejectIfUntrusted(event);

    if (typeof folderPath !== 'string' || !folderPath.trim()) {
      return { ok: false, frames: [], errors: [], error: 'Invalid folder path.' };
    }

    return await decode.loadFolder(folderPath);
  } catch (err) {
    console.error('dds:loadFolder error:', err);
    return { ok: false, frames: [], errors: [], error: err.message };
  }
});

// Native folder picker (Browse…). The main process owns the dialog; the
// renderer only ever receives the chosen path string.
ipcMain.handle('dds:selectFolder', async (event) => {
  try {
    rejectIfUntrusted(event);

    const { canceled, filePaths } = await dialog.showOpenDialog({
      title: 'Select a folder of .dds frames',
      buttonLabel: 'Select Folder',
      properties: ['openDirectory', 'createDirectory']
    });

    if (canceled || !Array.isArray(filePaths) || filePaths.length === 0) {
      return { ok: false, cancelled: true };
    }

    return { ok: true, path: filePaths[0] };
  } catch (err) {
    console.error('dds:selectFolder error:', err);
    return { ok: false, error: err.message };
  }
});

/**
 * Shared export path. Accepts the renderer's frame list, validates every
 * entry against the app-owned decode temp directory, then lets the user
 * pick the destination via a save dialog.
 */
async function runExport(event, frames, fps, rotate, kind) {
  rejectIfUntrusted(event);

  const safeFrames = validateFrameList(frames, decode.getStagedRoot());

  const { filePath } = await dialog.showSaveDialog({
    defaultPath: 'export.' + kind,
    filters: [
      { name: kind === 'gif' ? 'GIF Animation' : 'MP4 Video', extensions: [kind] },
      { name: 'All Files', extensions: ['*'] }
    ],
    properties: ['showOverwriteConfirmation']
  });

  if (!filePath) {
    return { ok: false, error: 'User cancelled save dialog' };
  }

  const safeFps = sanitizeNumber(fps, 24, 1, 120);
  const safeRotate = ALLOWED_ROTATIONS.includes(rotate) ? rotate : 0;

  return kind === 'gif'
    ? encode.exportGif(safeFrames, safeFps, filePath, safeRotate)
    : encode.exportMp4(safeFrames, safeFps, filePath, safeRotate);
}

ipcMain.handle('dds:exportMp4', async (event, frames, fps, rotate) => {
  try {
    return await runExport(event, frames, fps, rotate, 'mp4');
  } catch (err) {
    console.error('dds:exportMp4 error:', err);
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('dds:exportGif', async (event, frames, fps, rotate) => {
  try {
    return await runExport(event, frames, fps, rotate, 'gif');
  } catch (err) {
    console.error('dds:exportGif error:', err);
    return { ok: false, error: err.message };
  }
});

// Prevent new windows / popups from renderer content (defence in depth).
app.on('web-contents-created', (event, contents) => {
  contents.setWindowOpenHandler(({ url }) => {
    console.warn('Blocked window.open attempt to:', url);
    return { action: 'deny' };
  });
  contents.on('will-navigate', (event, url) => {
    // The initial load is a file:// URL; anything else is a renderer-driven
    // navigation attempt (e.g. a stray link) and must be blocked.
    if (!url.startsWith('file://')) {
      console.warn('Blocked navigation attempt to:', url);
      event.preventDefault();
    }
  });
});

function createWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    title: 'DDSReel',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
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
