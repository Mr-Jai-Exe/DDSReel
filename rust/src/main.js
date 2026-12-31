/**
 * DDSReel — Tauri Frontend
 *
 * This module replaces the Electron renderer (renderer/index.js).
 * Uses Tauri's invoke API instead of Electron's ipcRenderer.
 * All security hardening (safeFrameSrc, CSP, busy guard) preserved.
 */

// Wait for Tauri to be ready
document.addEventListener('DOMContentLoaded', async () => {
  // Ensure Tauri is available
  if (typeof __TAURI__ === 'undefined') {
    console.error('Tauri API not available - running outside Tauri?');
    return;
  }

  const { invoke, convertFileSrc } = __TAURI__.core;
  const { getCurrentWebview } = __TAURI__.webview;
  const { open: dialogOpen } = __TAURI__.dialog;

  // ============================================================================
  // State
  // ============================================================================
  let frames = [];                  // frames from dds_load_folder: { index, name, path, width, height }
  let orderedIndices = [];          // permutation of frame positions = current display order
  let selectedPos = 0;              // display position of the frame shown in the canvas
  let rotate = 0;                   // 0 | 90 | 180 | 270 — applied to preview and export
  let dragFromPos = null;           // display position currently being dragged
  let dragOverEl = null;            // frame item currently highlighted as drop target

  // Playback state
  let playing = false;
  let playTimer = null;

  // Preview state
  let zoomMode = 'fit';             // 'fit' | 1 | 2 | 4
  let bgMode = 'letterbox';         // 'letterbox' | 'checker' | 'dark'

  // ============================================================================
  // DOM Elements
  // ============================================================================
  const canvas = document.getElementById('preview');
  const ctx = canvas.getContext('2d');
  const frameListDiv = document.getElementById('frame-list');
  const fpsInput = document.getElementById('fps');
  const folderPathInput = document.getElementById('folderPath');
  const loadFolderBtn = document.getElementById('loadFolder');
  const browseFolderBtn = document.getElementById('browseFolder');
  const exportMp4Btn = document.getElementById('export-mp4');
  const exportGifBtn = document.getElementById('export-gif');
  const statusText = document.getElementById('status');
  const rotateSelect = document.getElementById('rotate');
  const busyOverlay = document.querySelector('.busy-overlay');
  const busyIndicator = document.querySelector('.busy-indicator');
  const dropZone = document.querySelector('.drop-zone');
  const transportPlayBtn = document.getElementById('transport-play');
  const transportStepBackBtn = document.getElementById('transport-step-back');
  const transportStepFwdBtn = document.getElementById('transport-step-fwd');
  const timeline = document.getElementById('timeline');
  const transportCounter = document.getElementById('transport-counter');
  const zoomSelect = document.getElementById('zoom');
  const bgModeSelect = document.getElementById('bg-mode');
  const frameSummary = document.getElementById('frame-summary');
  const toastHost = document.getElementById('toast-host');

  // ============================================================================
  // Toasts (replace blocking alerts)
  // ============================================================================
  function toast(message, kind) {
    if (!toastHost) return;
    const el = document.createElement('div');
    el.className = 'toast' + (kind ? ' ' + kind : '');
    el.textContent = message;
    toastHost.appendChild(el);
    setTimeout(() => {
      el.classList.add('leaving');
      setTimeout(() => el.remove(), 220);
    }, 4200);
    while (toastHost.children.length > 4) toastHost.firstChild.remove();
  }

  // ============================================================================
  // Busy state
  // ============================================================================
  let busy = false; // SEC-5: re-entry guard for load/export buttons

  function setBusy(isBusy, message) {
    busy = isBusy;
    loadFolderBtn.disabled = isBusy;
    exportMp4Btn.disabled = isBusy;
    exportGifBtn.disabled = isBusy;
    busyOverlay.hidden = !isBusy;
    busyIndicator.hidden = !isBusy;
    if (message !== undefined) statusText.textContent = message;
  }

  // ============================================================================
  // Frame source hardening (SEC-4)
  // ============================================================================
  /**
   * Convert an absolute filesystem path (from Rust's decode temp dir) into an
   * asset: URL the webview can load. Uses Tauri's convertFileSrc, which maps to
   * http://asset.localhost/... on Windows and asset://... on macOS/Linux.
   *
   * Only absolute paths are accepted: drive letters (C:\), UNC (\\host\share),
   * or rooted (/). Anything that looks like a URL scheme (http:, javascript:,
   * data:, ...) or a relative path is rejected. The asset protocol scope in
   * tauri.conf.json is the second layer of defence — the webview refuses any
   * asset: URL outside the allowed directories.
   */
  function toAssetUrl(pngPath) {
    if (!pngPath || typeof pngPath !== 'string') return '';
    // Reject anything that looks like a URL scheme (http:, javascript:, data:, ...)
    if (/^[a-z][a-z0-9+.-]*:/i.test(pngPath)) return '';
    // Accept only absolute paths: drive letters (C:\), UNC (\\host\share), or rooted (/)
    if (/^(?:[a-zA-Z]:[\\/]|\\\\|\/)/.test(pngPath)) {
      return convertFileSrc(pngPath);
    }
    return '';
  }

  // ============================================================================
  // Ordering helpers
  // ============================================================================
  function currentFrame() {
    if (frames.length === 0) return null;
    return frames[orderedIndices[selectedPos]] || null;
  }

  // ============================================================================
  // Frame strip + drag-and-drop reorder
  // ============================================================================
  function renderFrames() {
    frameListDiv.innerHTML = '';

    if (frames.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'empty-state';
      empty.textContent = 'No frames loaded. Pick a folder above or drop one here.';
      frameListDiv.appendChild(empty);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      updateCounters();
      updateSummary();
      return;
    }

    orderedIndices.forEach((framePos, displayPos) => {
      const frame = frames[framePos];
      if (!frame) return;

      const item = document.createElement('div');
      item.className = 'frame-item' + (selectedPos === displayPos ? ' active' : '');
      item.draggable = true;
      item.dataset.displayPos = String(displayPos);
      item.dataset.framePos = String(framePos);

      const img = document.createElement('img');
      // SEC-4 defence in depth: asset: URLs only — never http:, javascript:, etc.
      img.src = toAssetUrl(frame.path);
      img.alt = frame.name;
      img.draggable = false; // let the item, not the thumbnail, be the drag source

      const label = document.createElement('span');
      label.className = 'frame-index';
      label.textContent = frame.name;

      const removeBtn = document.createElement('button');
      removeBtn.className = 'remove-btn';
      removeBtn.textContent = '×';
      removeBtn.title = 'Remove frame from sequence';
      removeBtn.setAttribute('aria-label', 'Remove ' + frame.name);
      removeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        removeFrame(displayPos);
      });

      item.addEventListener('click', () => selectFrame(displayPos));

      item.addEventListener('dragstart', (e) => {
        dragFromPos = displayPos;
        item.classList.add('dragging');
        e.dataTransfer.setData('text/plain', String(displayPos));
        e.dataTransfer.effectAllowed = 'move';
      });

      item.addEventListener('dragover', (e) => {
        e.preventDefault(); // required to allow the drop
        e.dataTransfer.dropEffect = 'move';
        if (dragOverEl && dragOverEl !== item) dragOverEl.classList.remove('drag-over');
        dragOverEl = item;
        item.classList.add('drag-over');
      });

      item.addEventListener('drop', (e) => {
        e.preventDefault();
        clearDragHighlight();
        const from = dragFromPos !== null
          ? dragFromPos
          : parseInt(e.dataTransfer.getData('text/plain'), 10);
        moveFrame(from, displayPos);
      });

      item.addEventListener('dragend', () => {
        item.classList.remove('dragging');
        clearDragHighlight();
        dragFromPos = null;
      });

      item.appendChild(img);
      item.appendChild(label);
      item.appendChild(removeBtn);
      frameListDiv.appendChild(item);
    });

    updateCanvasPreview();
    updateCounters();
    updateSummary();
    syncTimeline();
  }

  function clearDragHighlight() {
    if (dragOverEl) {
      dragOverEl.classList.remove('drag-over');
      dragOverEl = null;
    }
  }

  function selectFrame(pos) {
    selectedPos = clampPos(pos);
    stopPlayback();
    renderFrames();
  }

  function clampPos(pos) {
    if (frames.length === 0) return 0;
    return Math.max(0, Math.min(frames.length - 1, pos));
  }

  /** Move the frame at fromPos to display position toPos; selection follows the moved frame. */
  function moveFrame(fromPos, toPos) {
    if (fromPos === null || Number.isNaN(fromPos)) return;
    if (fromPos < 0 || fromPos >= orderedIndices.length) return;
    if (toPos < 0 || toPos >= orderedIndices.length) return;
    if (fromPos === toPos) return;

    const [moved] = orderedIndices.splice(fromPos, 1);
    orderedIndices.splice(toPos, 0, moved);
    selectedPos = toPos;
    renderFrames();
  }

  /** Remove the frame at display position pos from the working sequence. */
  function removeFrame(pos) {
    if (pos < 0 || pos >= orderedIndices.length) return;
    const removedIndex = orderedIndices.splice(pos, 1)[0];
    const removed = frames[removedIndex];
    if (selectedPos >= orderedIndices.length) selectedPos = Math.max(0, orderedIndices.length - 1);
    else if (selectedPos > pos) selectedPos -= 1;
    toast('Removed ' + (removed ? removed.name : 'frame'));
    renderFrames();
  }

  // ============================================================================
  // Counters / summary / timeline
  // ============================================================================
  function updateCounters() {
    const total = frames.length;
    const cur = total === 0 ? 0 : selectedPos + 1;
    transportCounter.textContent = cur + ' / ' + total;
    timeline.max = String(Math.max(0, total - 1));
    timeline.value = String(Math.min(selectedPos, Math.max(0, total - 1)));
  }

  function updateSummary() {
    if (frames.length === 0) {
      frameSummary.textContent = 'No folder loaded.';
      return;
    }
    const first = currentFrame();
    const dims = first && first.width && first.height ? first.width + '×' + first.height : '';
    frameSummary.textContent = frames.length + ' frame(s) loaded' + (dims ? ' · ' + dims : '');
  }

  function syncTimeline() {
    timeline.max = String(Math.max(0, frames.length - 1));
    timeline.value = String(selectedPos);
  }

  // ============================================================================
  // Canvas preview (fit/zoom, letterbox/checker/dark, rotated)
  // ============================================================================
  function fitCanvasToWindow() {
    const container = canvas.parentElement;
    const cs = getComputedStyle(container);
    const padL = parseFloat(cs.paddingLeft || '0');
    const padR = parseFloat(cs.paddingRight || '0');
    const availW = container.clientWidth - padL - padR - 8;
    const availH = container.clientHeight - 8;
    canvas.width = Math.max(320, Math.floor(availW));
    canvas.height = Math.max(180, Math.floor(availH));
    updateCanvasPreview();
  }

  function paintBackground() {
    if (bgMode === 'checker') {
      const s = 12;
      for (let y = 0; y < canvas.height; y += s) {
        for (let x = 0; x < canvas.width; x += s) {
          ctx.fillStyle = ((x / s + y / s) % 2 === 0) ? '#1a1f2b' : '#151a24';
          ctx.fillRect(x, y, s, s);
        }
      }
    } else if (bgMode === 'dark') {
      ctx.fillStyle = '#05080f';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    } else {
      ctx.fillStyle = '#0b1120';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
  }

  function updateCanvasPreview() {
    paintBackground();
    if (frames.length === 0) return;

    const frame = currentFrame();
    if (!frame) return;

    // Same guard as the thumbnail strip: asset: URLs only (SEC-4).
    const src = toAssetUrl(frame.path);
    if (!src) return;

    const img = new Image();
    img.onload = () => drawPreview(img);
    img.onerror = () => {
      paintBackground();
      ctx.fillStyle = '#666';
      ctx.textAlign = 'center';
      ctx.fillText('Preview unavailable', canvas.width / 2, canvas.height / 2);
    };
    img.src = src;
  }

  /**
   * Draw img centered with the current rotation applied.
   * zoomMode 'fit' letterboxes to the canvas; numeric modes draw at 1x/2x/4x centered.
   */
  function drawPreview(img) {
    paintBackground();
    if (!img.width || !img.height) return;

    let dw; let dh;
    if (zoomMode === 'fit') {
      const swap = rotate === 90 || rotate === 270;
      const boundW = swap ? img.height : img.width;
      const boundH = swap ? img.width : img.height;
      const scale = Math.min(canvas.width / boundW, canvas.height / boundH);
      // drawImage runs AFTER ctx.rotate(), which swaps the axes back, so the
      // draw rectangle must use the ORIGINAL dimensions.
      dw = Math.max(1, Math.round(img.width * scale));
      dh = Math.max(1, Math.round(img.height * scale));
    } else {
      dw = img.width * zoomMode;
      dh = img.height * zoomMode;
    }

    ctx.save();
    ctx.translate(canvas.width / 2, canvas.height / 2);
    if (rotate) ctx.rotate((rotate * Math.PI) / 180);
    ctx.imageSmoothingEnabled = zoomMode !== 4;
    ctx.drawImage(img, -dw / 2, -dh / 2, dw, dh);
    ctx.restore();
  }

  // ============================================================================
  // Playback
  // ============================================================================
  function getFps() {
    const parsed = parseInt(fpsInput.value, 10);
    const val = Number.isNaN(parsed) ? 24 : Math.max(1, Math.min(120, parsed));
    fpsInput.value = val;
    return val;
  }

  function startPlayback() {
    if (frames.length < 2) {
      if (frames.length === 0) toast('Load a folder first', 'error');
      return;
    }
    playing = true;
    updatePlayButtons();
    scheduleNextFrame();
  }

  function scheduleNextFrame() {
    clearTimeout(playTimer);
    const interval = Math.max(1000 / Math.max(1, getFps()), 1000 / 120);
    playTimer = setTimeout(() => {
      if (!playing) return;
      selectedPos = (selectedPos + 1) % frames.length;
      renderFrames();
      scheduleNextFrame();
    }, interval);
  }

  function stopPlayback() {
    playing = false;
    clearTimeout(playTimer);
    updatePlayButtons();
  }

  function togglePlayback() {
    if (playing) stopPlayback();
    else startPlayback();
  }

  function updatePlayButtons() {
    if (playing) transportPlayBtn.classList.add('is-playing');
    else transportPlayBtn.classList.remove('is-playing');
    transportPlayBtn.title = (playing ? 'Pause' : 'Play') + ' (Space)';
  }

  function step(delta) {
    stopPlayback();
    if (frames.length === 0) return;
    selectedPos = (selectedPos + delta + frames.length) % frames.length;
    renderFrames();
  }

  // ============================================================================
  // Load folder
  // ============================================================================
  async function loadFolder(folderPath) {
    if (busy) return; // ignore re-entrant loads while an operation is running
    if (!folderPath) {
      toast('Enter a folder path first', 'error');
      return;
    }

    stopPlayback();
    setBusy(true, 'Loading frames…');
    try {
      const result = await invoke('dds_load_folder', { folderPath });

      if (!result || !result.ok) {
        const summary = (result && result.error) || 'Failed to load folder.';
        frames = [];
        orderedIndices = [];
        selectedPos = 0;
        renderFrames();
        statusText.textContent = summary;
        toast(summary, 'error');
        return;
      }

      frames = result.frames || [];
      orderedIndices = Array.from({ length: frames.length }, (_, i) => i);
      selectedPos = 0;
      renderFrames();

      if (frames.length > 0) {
        statusText.textContent = `Loaded ${frames.length} frame(s).`;
        toast(`Loaded ${frames.length} frame(s)`, 'success');
      } else {
        statusText.textContent = 'No .dds frames found in that folder.';
        toast('No .dds frames found', 'error');
      }
    } catch (err) {
      console.error('Failed to load folder:', err);
      frames = [];
      orderedIndices = [];
      selectedPos = 0;
      renderFrames();
      statusText.textContent = 'Failed to load folder.';
      toast('Failed to load folder: ' + err, 'error');
    } finally {
      setBusy(false);
    }
  }

  // ============================================================================
  // Export
  // ============================================================================
  async function exportSequence(label, invokeName) {
    if (busy) return;
    if (frames.length === 0) {
      toast('No frames loaded. Load a .dds folder first.', 'error');
      return;
    }

    const orderedFramePaths = orderedIndices.map(i => frames[i].path);
    const fpsVal = getFps();
    setBusy(true, `Exporting ${label}…`);
    try {
      const result = await invoke(invokeName, {
        frames: orderedFramePaths,
        outputPath: '',
        fps: fpsVal,
        rotate: rotate,
      });

      if (result && result.ok) {
        statusText.textContent = `${label} exported successfully.`;
        toast(`${label} exported to ${result.output}`, 'success');
      } else {
        const message = (result && result.error) || 'unknown error';
        statusText.textContent = `${label} export failed.`;
        toast(`${label} export failed: ` + message, 'error');
      }
    } catch (err) {
      console.error(`${label} export failed:`, err);
      statusText.textContent = `${label} export failed.`;
      toast(`${label} export failed: ` + err, 'error');
    } finally {
      setBusy(false);
    }
  }

  // ============================================================================
  // Folder picker (Browse…)
  // ============================================================================
  async function browseForFolder() {
    if (busy) return;
    try {
      const path = await dialogOpen({
        title: 'Select a folder of .dds frames',
        directory: true,
        multiple: false,
      });

      if (path) {
        folderPathInput.value = path;
        loadFolder(path);
      }
    } catch (err) {
      console.error('Folder picker failed:', err);
      toast('Folder picker failed: ' + err, 'error');
    }
  }

  // ============================================================================
  // Folder drop zone — Tauri 2 native drag-drop
  // ============================================================================
  /**
   * In Tauri 2, OS-level file drags are intercepted by the native window layer
   * and DOM dragover/drop events never fire for them. Tauri instead emits a
   * drag-drop event stream on the webview with payload.type:
   *   'enter' | 'over' | 'drop' | 'leave'
   * where payload.paths is the array of dropped absolute paths. We use the
   * drop position to decide whether the drop landed on the drop zone, the
   * frame list, or anywhere else (whole window accepts folder drops).
   */
  async function setupNativeDragDrop() {
    const unlisten = await getCurrentWebview().onDragDropEvent((event) => {
      const payload = event.payload;

      if (payload.type === 'enter' || payload.type === 'over') {
        // Highlight the drop zone while a native drag hovers anywhere in the window
        dropZone.classList.add('dragover');
        return;
      }

      if (payload.type === 'leave') {
        dropZone.classList.remove('dragover');
        return;
      }

      if (payload.type === 'drop') {
        dropZone.classList.remove('dragover');
        const paths = Array.isArray(payload.paths) ? payload.paths : [];
        if (paths.length === 0) {
          toast('Drop contained no files', 'error');
          return;
        }

        // Prefer a directory if one was dropped; otherwise use the first path's parent
        // (handles dropping a single .dds file from inside the frame folder).
        let folder = paths.find((p) => p && !/\.[a-z0-9]+$/i.test(p));
        if (!folder) {
          const first = paths[0];
          const idx = Math.max(first.lastIndexOf('\\'), first.lastIndexOf('/'));
          folder = idx > 0 ? first.slice(0, idx) : first;
        }

        folderPathInput.value = folder;
        loadFolder(folder);
      }
    });

    window._dragDropUnlisten = unlisten;
  }

  // Prevent navigation on drop anywhere (safety net for in-app HTML5 drags)
  document.addEventListener('dragover', (e) => e.preventDefault());
  document.addEventListener('drop', (e) => e.preventDefault());

  // ============================================================================
  // Event wiring
  // ============================================================================
  loadFolderBtn.addEventListener('click', () => loadFolder(folderPathInput.value.trim()));
  browseFolderBtn.addEventListener('click', browseForFolder);
  folderPathInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') loadFolder(folderPathInput.value.trim());
  });

  fpsInput.addEventListener('change', () => getFps());
  fpsInput.addEventListener('keyup', (e) => {
    if (e.key === 'Enter') getFps();
  });

  rotateSelect.addEventListener('change', () => {
    const val = parseInt(rotateSelect.value, 10);
    rotate = [0, 90, 180, 270].includes(val) ? val : 0;
    updateCanvasPreview();
  });

  zoomSelect.addEventListener('change', () => {
    zoomMode = zoomSelect.value === 'fit'
      ? 'fit'
      : Math.max(1, Math.min(8, parseInt(zoomSelect.value, 10) || 1));
    updateCanvasPreview();
  });

  bgModeSelect.addEventListener('change', () => {
    bgMode = ['letterbox', 'checker', 'dark'].includes(bgModeSelect.value) ? bgModeSelect.value : 'letterbox';
    updateCanvasPreview();
  });

  transportPlayBtn.addEventListener('click', togglePlayback);
  transportStepBackBtn.addEventListener('click', () => step(-1));
  transportStepFwdBtn.addEventListener('click', () => step(1));

  timeline.addEventListener('input', () => {
    stopPlayback();
    selectedPos = clampPos(parseInt(timeline.value, 10) || 0);
    renderFrames();
  });

  exportMp4Btn.addEventListener('click', () => exportSequence('MP4', 'export_mp4_cmd'));
  exportGifBtn.addEventListener('click', () => exportSequence('GIF', 'export_gif_cmd'));

  window.addEventListener('resize', fitCanvasToWindow);

  // ============================================================================
  // Keyboard shortcuts
  // ============================================================================
  document.addEventListener('keydown', (e) => {
    const target = e.target || {};
    const typing = target.tagName === 'INPUT' || target.tagName === 'SELECT' || target.tagName === 'TEXTAREA';

    if (e.ctrlKey && !e.shiftKey && !e.altKey) {
      const k = e.key.toLowerCase();
      if (k === 'o') { e.preventDefault(); loadFolder(folderPathInput.value.trim()); return; }
      if (k === 'l') { e.preventDefault(); browseForFolder(); return; }
      if (k === 'e') { e.preventDefault(); exportSequence('MP4', 'export_mp4_cmd'); return; }
      if (k === 'g') { e.preventDefault(); exportSequence('GIF', 'export_gif_cmd'); return; }
      return;
    }

    if (typing) return;

    if (e.key === ' ') { e.preventDefault(); togglePlayback(); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); step(-1); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); step(1); }
    else if (e.key === 'Home') { e.preventDefault(); selectFrame(0); }
    else if (e.key === 'End') { e.preventDefault(); selectFrame(frames.length - 1); }
    else if (e.key === 'Delete') {
      if (frames.length > 0) { e.preventDefault(); removeFrame(selectedPos); }
    }
  });

  // ============================================================================
  // Init
  // ============================================================================
  setupNativeDragDrop().catch((err) => console.error('Drag-drop setup failed:', err));

  updatePlayButtons();
  renderFrames();
  fitCanvasToWindow();
});
