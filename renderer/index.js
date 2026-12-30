window.addEventListener('load', async () => {
  // State
  let frames = [];                  // frames from loadFolder: { index, name, pngPath, width, height }
  let orderedIndices = [];          // permutation of frame positions = current display order
  let selectedPos = 0;              // display position of the frame shown in the canvas
  let rotate = 0;                   // 0 | 90 | 180 | 270 — applied to preview and export
  let dragFromPos = null;           // display position currently being dragged
  let dragOverEl = null;            // frame item currently highlighted as drop target

  const canvas = document.getElementById('preview');
  const ctx = canvas.getContext('2d');
  const frameListDiv = document.getElementById('frame-list');
  const fpsInput = document.getElementById('fps');
  const folderPathInput = document.getElementById('folderPath');
  const loadFolderBtn = document.getElementById('loadFolder');
  const exportMp4Btn = document.getElementById('export-mp4');
  const exportGifBtn = document.getElementById('export-gif');
  const statusText = document.getElementById('status');
  const rotateSelect = document.getElementById('rotate');
  const busyOverlay = document.querySelector('.busy-overlay');
  const busyIndicator = document.querySelector('.busy-indicator');
  const dropZone = document.querySelector('.drop-zone');

  // -- Busy state --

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

  // -- Frame source hardening (SEC-4) --

  /**
   * The renderer only ever loads frame previews from the app's own decode
   * temp directory. Only absolute filesystem paths or file: URLs are
   * accepted as image sources; anything with a URL scheme (http:, https:,
   * javascript:, data:, ...) or a relative path is rejected. The page CSP
   * in index.html enforces the same policy at the browser level.
   */
  function toFileUrl(p) {
    const normalized = p.replace(/\\/g, '/');
    const withSlash = normalized.startsWith('/') ? normalized : '/' + normalized;
    return encodeURI('file://' + withSlash);
  }

  function safeFrameSrc(pngPath) {
    if (typeof pngPath !== 'string' || pngPath.length === 0) return '';
    if (pngPath.startsWith('file:')) return encodeURI(pngPath);
    // Reject anything that looks like a URL scheme (http:, javascript:, ...).
    if (/^[a-z][a-z0-9+.-]*:/i.test(pngPath)) return '';
    // Accept only UNC (\\host\share), drive letters (C:\), or rooted (/x) paths.
    if (!/^(\\\\|\/\/|[a-z]:[\\/]|\/)/i.test(pngPath)) return '';
    return toFileUrl(pngPath);
  }

  // -- Frame strip + drag-and-drop reorder --

  function renderFrames() {
    frameListDiv.innerHTML = '';

    if (frames.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'empty-state';
      empty.textContent = 'No .dds files loaded. Enter a folder path and click "Load Folder".';
      frameListDiv.appendChild(empty);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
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
      // SEC-4 defence in depth: file: URLs only — never http:, javascript:, etc.
      img.src = safeFrameSrc(frame.pngPath);
      img.alt = frame.name;
      img.draggable = false; // let the item, not the thumbnail, be the drag source
      img.width = 64;

      const label = document.createElement('span');
      label.className = 'frame-index';
      label.textContent = frame.name;

      item.addEventListener('click', () => selectFrame(displayPos));

      item.addEventListener('dragstart', (e) => {
        dragFromPos = displayPos;
        e.dataTransfer.setData('text/plain', String(displayPos));
        e.dataTransfer.effectAllowed = 'move';
        item.style.opacity = '0.4';
      });

      item.addEventListener('dragover', (e) => {
        e.preventDefault(); // required to allow the drop
        e.dataTransfer.dropEffect = 'move';
        if (dragOverEl && dragOverEl !== item) dragOverEl.style.outline = '';
        dragOverEl = item;
        item.style.outline = '2px solid var(--accent)';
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
        item.style.opacity = '';
        clearDragHighlight();
        dragFromPos = null;
      });

      item.appendChild(img);
      item.appendChild(label);
      frameListDiv.appendChild(item);
    });

    updateCanvasPreview();
  }

  function clearDragHighlight() {
    if (dragOverEl) {
      dragOverEl.style.outline = '';
      dragOverEl = null;
    }
  }

  function selectFrame(pos) {
    selectedPos = pos;
    renderFrames();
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

  // -- Canvas preview (fit-to-window, letterboxed, rotated) --

  function fitCanvasToWindow() {
    const container = canvas.parentElement;
    const cs = getComputedStyle(container);
    const availW = container.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    const w = Math.max(320, Math.floor(availW));
    // 16:9 viewport capped so the canvas cannot dominate short windows
    const maxH = Math.max(180, window.innerHeight - 260);
    canvas.width = w;
    canvas.height = Math.min(Math.round((w * 9) / 16), maxH);
    updateCanvasPreview();
  }

  function updateCanvasPreview() {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (frames.length === 0) return;

    const frame = frames[orderedIndices[selectedPos]];
    if (!frame) return;

    // Same guard as the thumbnail strip: file: URLs only (SEC-4).
    const src = safeFrameSrc(frame.pngPath);
    if (!src) {
      ctx.fillStyle = '#666';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      return;
    }

    const img = new Image();
    img.onload = () => drawLetterboxed(img);
    img.onerror = () => {
      ctx.fillStyle = '#666';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    };
    img.src = src;
  }

  /** Draw img centered in the canvas, letterboxed, with the current rotation applied. */
  function drawLetterboxed(img) {
    // Rotated bounding box — used ONLY to compute the fit scale.
    const swap = rotate === 90 || rotate === 270;
    const boundW = swap ? img.height : img.width;
    const boundH = swap ? img.width : img.height;
    if (!boundW || !boundH) return;

    const scale = Math.min(canvas.width / boundW, canvas.height / boundH);
    // drawImage runs AFTER ctx.rotate(), which swaps the axes back, so the
    // draw rectangle must use the ORIGINAL dimensions. Using the swapped
    // bounds here stretched the preview for 90°/270° on non-square frames
    // and made it disagree with the exported output (finding C1).
    const dw = Math.max(1, Math.round(img.width * scale));
    const dh = Math.max(1, Math.round(img.height * scale));

    ctx.save();
    ctx.translate(canvas.width / 2, canvas.height / 2);
    if (rotate) ctx.rotate((rotate * Math.PI) / 180);
    ctx.drawImage(img, -dw / 2, -dh / 2, dw, dh);
    ctx.restore();
  }

  // -- FPS --

  /** Clamp the FPS input to 1..120 (default 24) and return the value. */
  function getFps() {
    const parsed = parseInt(fpsInput.value, 10);
    const val = Number.isNaN(parsed) ? 24 : Math.max(1, Math.min(120, parsed));
    fpsInput.value = val;
    return val;
  }

  // -- Load folder --

  async function loadFolder(folderPath) {
    if (busy) return; // ignore re-entrant loads while an operation is running
    if (!folderPath) {
      statusText.textContent = 'Enter a folder path first.';
      return;
    }

    setBusy(true, 'Loading frames…');
    try {
      const result = await window.ddsreel.loadFolder(folderPath);
      const frameErrors = result && Array.isArray(result.errors) ? result.errors : [];

      if (!result || !result.ok) {
        const summary = (result && result.error) || 'Failed to load folder.';
        frames = [];
        orderedIndices = [];
        selectedPos = 0;
        renderFrames();
        statusText.textContent = summary;
        alert([summary, ...frameErrors].join('\n'));
        return;
      }

      frames = result.frames || [];
      orderedIndices = Array.from({ length: frames.length }, (_, i) => i);
      selectedPos = 0;
      renderFrames();

      if (frameErrors.length > 0) {
        statusText.textContent = `Loaded ${frames.length} frame(s); skipped ${frameErrors.length}.`;
        alert('Some frames could not be decoded:\n' + frameErrors.join('\n'));
      } else {
        statusText.textContent = `Loaded ${frames.length} frame(s).`;
      }
    } catch (err) {
      console.error('Failed to load folder:', err);
      frames = [];
      orderedIndices = [];
      selectedPos = 0;
      renderFrames();
      statusText.textContent = 'Failed to load folder.';
      alert('Failed to load folder: ' + err.message);
    } finally {
      setBusy(false);
    }
  }

  // -- Export (rotation passed as 3rd IPC arg; main/preload consume it from Task 4) --

  async function exportSequence(label, bridgeMethod) {
    if (busy) return; // ignore clicks while an operation is running
    if (frames.length === 0) {
      alert('No frames loaded. Load a .dds folder first.');
      return;
    }

    const orderedFrames = orderedIndices.map(i => frames[i]);
    const fpsVal = getFps();
    setBusy(true, `Exporting ${label}…`);
    try {
      const result = await window.ddsreel[bridgeMethod](orderedFrames, fpsVal, rotate);
      if (result && result.ok) {
        statusText.textContent = `${label} exported successfully.`;
        alert(`${label} exported successfully to ` + result.output);
      } else {
        const message = (result && result.error) || 'unknown error';
        statusText.textContent = `${label} export failed.`;
        alert(`${label} export failed: ` + message);
      }
    } catch (err) {
      console.error(`${label} export failed:`, err);
      statusText.textContent = `${label} export failed.`;
      alert(`${label} export failed: ` + err.message);
    } finally {
      setBusy(false);
    }
  }

  // -- Folder drop zone --

  /**
   * Resolve a dropped file to its filesystem path. Electron >= 32 removed
   * File.path; preload exposes webUtils.getPathForFile (finding I1). The
   * file.path fallback keeps older Electron builds working.
   */
  function resolveDroppedPath(file) {
    if (!file) return null;
    const bridge = window.ddsreel;
    if (bridge && typeof bridge.getPathForFile === 'function') {
      const resolved = bridge.getPathForFile(file);
      if (typeof resolved === 'string' && resolved) return resolved;
    }
    if (typeof file.path === 'string' && file.path) return file.path;
    return null;
  }

  dropZone.addEventListener('dragenter', (e) => {
    e.preventDefault();
    dropZone.classList.add('dragover');
  });

  dropZone.addEventListener('dragover', (e) => {
    e.preventDefault(); // required for the browser to allow the drop
    e.dataTransfer.dropEffect = 'copy';
    dropZone.classList.add('dragover');
  });

  dropZone.addEventListener('dragleave', (e) => {
    // Only clear when the pointer truly leaves the zone, not when moving
    // over child elements (dragleave also fires on child boundaries).
    if (!dropZone.contains(e.relatedTarget)) dropZone.classList.remove('dragover');
  });

  dropZone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropZone.classList.remove('dragover');
    const files = e.dataTransfer && e.dataTransfer.files;
    const droppedPath = resolveDroppedPath(files && files[0]);
    if (!droppedPath) {
      statusText.textContent = 'Could not resolve the dropped item. Drag a folder from your file manager.';
      return;
    }
    folderPathInput.value = droppedPath;
    // Existing load path: the main process validates the folder and reports
    // errors (non-folder / unreadable paths fail with a status message).
    loadFolder(droppedPath);
  });

  // Without preventDefault, Electron navigates the whole window to any file
  // dropped anywhere on the page. The drop zone handles its own drops above.
  document.addEventListener('dragover', (e) => e.preventDefault());
  document.addEventListener('drop', (e) => e.preventDefault());

  // -- Event wiring --

  loadFolderBtn.addEventListener('click', () => loadFolder(folderPathInput.value.trim()));

  fpsInput.addEventListener('change', () => getFps());
  fpsInput.addEventListener('keyup', (e) => {
    if (e.key === 'Enter') getFps();
  });

  rotateSelect.addEventListener('change', () => {
    const val = parseInt(rotateSelect.value, 10);
    rotate = [0, 90, 180, 270].includes(val) ? val : 0;
    updateCanvasPreview();
  });

  exportMp4Btn.addEventListener('click', () => exportSequence('MP4', 'exportMp4'));
  exportGifBtn.addEventListener('click', () => exportSequence('GIF', 'exportGif'));

  window.addEventListener('resize', fitCanvasToWindow);

  // -- Init --
  renderFrames();
  fitCanvasToWindow();
});
