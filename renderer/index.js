window.addEventListener('load', async () => {
  // State
  let frames = [];                        // frames array from loadFolder: { index, name, pngPath, width, height }
  let selectedPos = 0;                    // position within orderedIndices
  let fps = 24;
  let orderedIndices = [];                // permutation of [0,1,2,...,n-1] showing current display order

  const canvas = document.getElementById('preview');
  const ctx = canvas.getContext('2d');
  const frameListDiv = document.getElementById('frame-list');
  const fpsInput = document.getElementById('fps');
  const folderPathInput = document.getElementById('folderPath');
  const loadFolderBtn = document.getElementById('loadFolder');
  const exportMp4Btn = document.getElementById('export-mp4');
  const exportGifBtn = document.getElementById('export-gif');
  const statusText = document.getElementById('status');

  /**
   * Initialize orderedIndices based on current frame count.
   * If frames are already loaded, rebuild from their count.
   */
  function initOrderedIndices() {
    orderedIndices = frames.length > 0
      ? Array.from({ length: frames.length }, (_, i) => i)
      : [];
  }

  function setBusy(isBusy, message) {
    loadFolderBtn.disabled = isBusy;
    exportMp4Btn.disabled = isBusy;
    exportGifBtn.disabled = isBusy;
    if (message !== undefined) statusText.textContent = message;
  }

  /**
   * Render the frame strip and canvas preview based on current state.
   * Called whenever frames, selection, or order changes.
   */
  function renderFrames() {
    frameListDiv.innerHTML = '';

    if (frames.length === 0) {
      frameListDiv.innerHTML = '<p class="empty-state">No .dds files loaded. Enter a folder path and click "Load Folder".</p>';
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      return;
    }

    // Create a frame item for each position in the ordered indices
    orderedIndices.forEach((framePos, displayPos) => {
      const frame = frames[framePos];
      if (!frame) return;

      const item = document.createElement('div');
      item.className = `frame-item${selectedPos === displayPos ? ' active' : ''}`;
      item.dataset.displayPos = displayPos;
      item.dataset.framePos = framePos;

      // Thumbnail image
      const img = document.createElement('img');
      img.src = frame.pngPath;
      img.alt = `${frame.name} (frame ${frame.index})`;
      img.onload = () => { /* thumbnail loaded */ };
      img.onerror = () => {
        img.src = '';
        img.alt = 'Failed to load';
      };
      img.width = 64; // thumbnail width

      // Frame index label
      const indexSpan = document.createElement('span');
      indexSpan.className = 'frame-index';
      indexSpan.textContent = `Idx ${frame.index}`;

      // Up reorder button
      const upBtn = document.createElement('span');
      upBtn.className = 'reorder-btn up';
      upBtn.textContent = '↑';
      upBtn.title = 'Move up';
      upBtn.onclick = e => { e.stopPropagation(); reorderUp(displayPos); };

      // Down reorder button
      const downBtn = document.createElement('span');
      downBtn.className = 'reorder-btn down';
      downBtn.textContent = '↓';
      downBtn.title = 'Move down';
      downBtn.onclick = e => { e.stopPropagation(); reorderDown(displayPos); };

      // Click to select this frame
      item.addEventListener('click', () => selectFrame(displayPos));

      item.appendChild(img);
      item.appendChild(indexSpan);
      item.appendChild(upBtn);
      item.appendChild(downBtn);

      frameListDiv.appendChild(item);
    });

    // Update canvas preview
    updateCanvasPreview();
  }

  /**
   * Select the frame at the given display position.
   * Updates selectedPos, re-renders highlighting, and draws the canvas.
   */
  function selectFrame(pos) {
    selectedPos = pos;
    renderFrames();
  }

  /**
   * Reorder the frame at display position up by one.
   * Swaps positions in orderedIndices and re-renders.
   */
  function reorderUp(pos) {
    if (pos === 0) return; // already at top

    // Swap in orderedIndices
    const temp = orderedIndices[pos];
    orderedIndices[pos] = orderedIndices[pos - 1];
    orderedIndices[pos - 1] = temp;

    // After swap, the frame that moved up is now at pos-1;
    // select it (or keep selection on the moved frame)
    selectedPos = pos - 1;
    renderFrames();
  }

  /**
   * Reorder the frame at display position down by one.
   * Swaps positions in orderedIndices and re-renders.
   */
  function reorderDown(pos) {
    if (pos >= orderedIndices.length - 1) return; // already at bottom

    // Swap in orderedIndices
    const temp = orderedIndices[pos];
    orderedIndices[pos] = orderedIndices[pos + 1];
    orderedIndices[pos + 1] = temp;

    // After swap, the frame that moved down is now at pos+1
    selectedPos = pos + 1;
    renderFrames();
  }

  /**
   * Update the canvas preview with the currently selected frame.
   * Letterboxes the frame's PNG to fit the canvas while maintaining aspect ratio.
   */
  function updateCanvasPreview() {
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    if (frames.length === 0) return;

    const framePos = orderedIndices[selectedPos];
    const frame = frames[framePos];
    if (!frame) return;

    const img = new Image();
    img.onload = () => {
      const canvasRatio = canvas.width / canvas.height;
      const imgRatio = img.width / img.height;

      let drawWidth, drawHeight, drawX, drawY;

      if (imgRatio > canvasRatio) {
        // Image is wider than canvas: fit by width
        drawWidth = canvas.width;
        drawHeight = canvas.width / imgRatio;
        drawX = 0;
        drawY = (canvas.height - drawHeight) / 2;
      } else {
        // Image is taller or same: fit by height
        drawHeight = canvas.height;
        drawWidth = canvas.height * imgRatio;
        drawX = (canvas.width - drawWidth) / 2;
        drawY = 0;
      }

      ctx.drawImage(img, drawX, drawY, drawWidth, drawHeight);
    };
    img.onerror = () => {
      ctx.fillStyle = '#666';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    };
    img.src = frame.pngPath;
  }

  /**
   * Update the FPS state and input element.
   * Clamps value between 1 and 120.
   */
  function updateFPS(value) {
    fps = Math.max(1, Math.min(120, value !== undefined ? Math.floor(value) : 24));
    fpsInput.value = fps;
  }

  /**
   * Load a folder of .dds files via the Task 2 bridge.
   * Calls window.ddsreel.loadFolder(folderPath) and renders the result.
   */
  async function loadFolder(folderPath) {
    if (!folderPath) {
      updateFPS(24);
      renderFrames();
      return;
    }

    setBusy(true, 'Loading frames…');
    try {
      const result = await window.ddsreel.loadFolder(folderPath);
      const frameErrors = result && Array.isArray(result.errors) ? result.errors : [];

      if (!result || !result.ok) {
        const summary = result && result.error ? result.error : 'Failed to load folder.';
        frames = [];
        initOrderedIndices();
        selectedPos = 0;
        renderFrames();
        statusText.textContent = summary;
        alert([summary, ...frameErrors].join('\n'));
        return;
      }

      frames = result.frames || [];
      initOrderedIndices();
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
      initOrderedIndices();
      selectedPos = 0;
      renderFrames();
      statusText.textContent = 'Failed to load folder.';
      alert('Failed to load folder: ' + err.message);
    } finally {
      setBusy(false);
    }
  }

  // -- Event listeners --

  // Load folder button
  loadFolderBtn.addEventListener('click', () => {
    const path = folderPathInput.value.trim();
    loadFolder(path);
  });

  // FPS input change
  fpsInput.addEventListener('change', (e) => {
    updateFPS(parseInt(e.target.value, 10));
  });

  // Allow FPS input via Enter key
  fpsInput.addEventListener('keyup', (e) => {
    if (e.key === 'Enter') {
      updateFPS(parseInt(fpsInput.value, 10));
    }
  });

  // Export MP4 button
  exportMp4Btn.addEventListener('click', async () => {
    if (frames.length === 0) {
      alert('No frames loaded. Load a .dds folder first.');
      return;
    }

    // Re-stage frames in orderedIndices order for export
    const orderedFrames = orderedIndices.map(i => frames[i]);
    const fpsVal = Math.max(1, Math.min(120, parseInt(fpsInput.value, 10) || 24));
    setBusy(true, 'Exporting MP4…');
    try {
      const result = await window.ddsreel.exportMp4(orderedFrames, fpsVal);
      if (result && result.ok) {
        statusText.textContent = 'MP4 exported successfully.';
        alert('MP4 exported successfully to ' + result.output);
      } else {
        const message = result && result.error ? result.error : 'unknown error';
        statusText.textContent = 'MP4 export failed.';
        alert('MP4 export failed: ' + message);
      }
    } catch (err) {
      console.error('MP4 export failed:', err);
      statusText.textContent = 'MP4 export failed.';
      alert('MP4 export failed: ' + err.message);
    } finally {
      setBusy(false);
    }
  });

  // Export GIF button
  exportGifBtn.addEventListener('click', async () => {
    if (frames.length === 0) {
      alert('No frames loaded. Load a .dds folder first.');
      return;
    }

    // Re-stage frames in orderedIndices order for export
    const orderedFrames = orderedIndices.map(i => frames[i]);
    const fpsVal = Math.max(1, Math.min(120, parseInt(fpsInput.value, 10) || 24));
    setBusy(true, 'Exporting GIF…');
    try {
      const result = await window.ddsreel.exportGif(orderedFrames, fpsVal);
      if (result && result.ok) {
        statusText.textContent = 'GIF exported successfully.';
        alert('GIF exported successfully to ' + result.output);
      } else {
        const message = result && result.error ? result.error : 'unknown error';
        statusText.textContent = 'GIF export failed.';
        alert('GIF export failed: ' + message);
      }
    } catch (err) {
      console.error('GIF export failed:', err);
      statusText.textContent = 'GIF export failed.';
      alert('GIF export failed: ' + err.message);
    } finally {
      setBusy(false);
    }
  });

  // Initialize UI
  initOrderedIndices();
  renderFrames();
});