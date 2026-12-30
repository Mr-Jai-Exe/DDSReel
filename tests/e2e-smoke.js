/**
 * End-to-end smoke test for DDSReel.
 *
 * Exercises app startup, renderer-level drag-drop reorder + rotation through
 * the IPC contract (real renderer/index.js driven in a vm with a spy bridge),
 * DDS loading, reordered export to MP4 and GIF (unrotated), rotated exports
 * (MP4 at 90°, GIF at 270°), non-square rotation dimension swap + 180° pixel
 * orientation, and temp-dir cleanup.
 * Requires ffmpeg on PATH and a folder of decodable .dds files. Missing fixtures,
 * startup failures, and export failures all produce a non-zero exit status.
 */

const assert = require('assert');
const { spawn, spawnSync, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const TEST_FOLDER = process.argv[2] || null;
const PROJECT_ROOT = path.resolve(__dirname, '..');
const OUTPUT_PATHS = [
  path.join(PROJECT_ROOT, 'test-export.mp4'),
  path.join(PROJECT_ROOT, 'test-export.gif'),
  path.join(PROJECT_ROOT, 'test-export-rotated-90.mp4'),
  path.join(PROJECT_ROOT, 'test-export-rotated-270.gif'),
  path.join(PROJECT_ROOT, 'test-probe-src-16x8.png'),
  path.join(PROJECT_ROOT, 'test-export-rotated-90-nonsquare.mp4'),
  path.join(PROJECT_ROOT, 'test-export-rotated-180-nonsquare.mp4')
];

function findFfmpeg() {
  try {
    const command = process.platform === 'win32' ? 'where' : 'which';
    const output = execFileSync(command, ['ffmpeg'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    });
    return output.split(/\r?\n/).map(line => line.trim()).find(Boolean) || 'ffmpeg';
  } catch (err) {
    return 'ffmpeg';
  }
}

const FFMPEG_PATH = findFfmpeg();

/** Read pixel dimensions of a media file via ffprobe (falling back to `ffmpeg -i` parsing). */
function probeDimensions(file) {
  const probe = spawnSync('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height', '-of', 'csv=p=0', file
  ], { encoding: 'utf8' });
  if (probe.status === 0) {
    const parts = String(probe.stdout).trim().split(',');
    return { width: parseInt(parts[0], 10), height: parseInt(parts[1], 10) };
  }
  const info = spawnSync(FFMPEG_PATH, ['-i', file], { encoding: 'utf8' });
  const match = String(info.stderr || '').match(/(\d{2,5})x(\d{2,5})/);
  if (!match) throw new Error('Could not determine dimensions of ' + file);
  return { width: parseInt(match[1], 10), height: parseInt(match[2], 10) };
}

/** Decode the first frame of a media file to raw rgb24 bytes (width*3 per row). */
function extractFirstFrameRgb(file) {
  const result = spawnSync(FFMPEG_PATH, [
    '-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'
  ], { maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) throw new Error('Failed to extract first frame of ' + file);
  return result.stdout;
}

// decode stages PNGs in `ddsreel-*` dirs; encode stages frames in `ddsreel-export-*` dirs.
function listDdsreelTempDirs() {
  return fs.readdirSync(os.tmpdir(), { withFileTypes: true })
    .filter(entry => entry.isDirectory() && entry.name.startsWith('ddsreel-'))
    .map(entry => path.join(os.tmpdir(), entry.name));
}

function runElectronApp() {
  // The electron npm package exports its platform-specific executable path here.
  const electronBinary = require('electron');
  return spawn(electronBinary, [], {
    cwd: PROJECT_ROOT,
    stdio: 'ignore'
  });
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Renderer integration harness (fix I3).
 *
 * Runs the REAL renderer/index.js in a vm against minimal DOM stubs and a
 * spy `window.ddsreel` bridge, so drag-drop reorder, rotation preview draws,
 * and the export IPC contract (orderedFrames, fps, rotate) are exercised
 * without a GUI. Canvas draws are recorded, not rasterized; pixel-level
 * rotation correctness is covered separately by the ffprobe dimension and
 * raw-pixel assertions below.
 */
function buildRendererHarness() {
  const recorded = { rotate: [], drawImage: [], alerts: [] };
  const ipcCalls = [];
  let loadResult = { ok: true, frames: [], errors: [] };

  function makeElement(tag) {
    const el = {
      tagName: tag,
      children: [],
      parentElement: null,
      style: {},
      dataset: {},
      _listeners: {},
      _classes: new Set(),
      hidden: false,
      disabled: false,
      draggable: false,
      value: '',
      textContent: '',
      className: '',
      addEventListener(type, fn) { (el._listeners[type] = el._listeners[type] || []).push(fn); },
      appendChild(child) { el.children.push(child); child.parentElement = el; return child; },
      contains(node) {
        if (node === el) return true;
        return el.children.some(child => child.contains(node));
      }
    };
    el.classList = {
      add: (c) => el._classes.add(c),
      remove: (c) => el._classes.delete(c),
      contains: (c) => el._classes.has(c)
    };
    Object.defineProperty(el, 'innerHTML', {
      get() { return el._html || ''; },
      set(v) { el._html = v; if (v === '') el.children = []; }
    });
    return el;
  }

  function fire(el, type, props) {
    const event = Object.assign({
      type,
      target: el,
      currentTarget: el,
      defaultPrevented: false,
      preventDefault() { event.defaultPrevented = true; }
    }, props || {});
    (el._listeners[type] || []).slice().forEach(fn => fn.call(el, event));
    return event;
  }

  function makeDataTransfer(props) {
    const store = {};
    return Object.assign({
      effectAllowed: '',
      dropEffect: '',
      files: [],
      setData(k, v) { store[k] = v; },
      getData(k) { return store[k] !== undefined ? store[k] : ''; }
    }, props || {});
  }

  // Recording canvas context + canvas element inside a sized container.
  const ctx = {
    fillStyle: '',
    clearRect() {}, fillRect() {}, save() {}, restore() {}, translate() {},
    rotate(rad) { recorded.rotate.push(rad); },
    drawImage(img, x, y, w, h) { recorded.drawImage.push({ img, w, h }); }
  };

  const byId = {};
  ['fps', 'folderPath', 'loadFolder', 'browseFolder', 'export-mp4', 'export-gif', 'status', 'rotate',
   'frame-list', 'transport-play', 'transport-step-back', 'transport-step-fwd',
   'timeline', 'transport-counter', 'zoom', 'bg-mode', 'frame-summary', 'toast-host']
    .forEach(id => { byId[id] = makeElement('div'); });
  ['fps', 'folderPath', 'loadFolder', 'export-mp4', 'export-gif', 'status', 'rotate', 'frame-list']
    .forEach(id => { byId[id] = makeElement('div'); });
  byId.fps.value = '24';
  byId.rotate.value = '0';

  const canvasEl = makeElement('canvas');
  canvasEl.width = 640;
  canvasEl.height = 360;
  canvasEl.getContext = () => ctx;
  byId.preview = canvasEl;
  const canvasContainer = makeElement('div');
  canvasContainer.clientWidth = 800;
  canvasContainer.clientHeight = 450;
  canvasContainer.appendChild(canvasEl);
  canvasEl.width = 640;
  canvasEl.height = 360;
  canvasEl.getContext = () => ctx;
  byId.preview = canvasEl;
  const canvasContainer = makeElement('div');
  canvasContainer.clientWidth = 800;
  canvasContainer.appendChild(canvasEl);

  const busyOverlay = makeElement('div');
  const busyIndicator = makeElement('span');
  const dropZone = makeElement('div');
  const queryMap = { '.busy-overlay': busyOverlay, '.busy-indicator': busyIndicator, '.drop-zone': dropZone };

  const documentStub = {
    _listeners: {},
    getElementById: (id) => byId[id] || null,
    querySelector: (sel) => queryMap[sel] || null,
    createElement: (tag) => makeElement(tag),
    addEventListener(type, fn) { (documentStub._listeners[type] = documentStub._listeners[type] || []).push(fn); }
  };

  // Image stub: reports configurable dimensions and fires onload asynchronously.
  const imageDims = { width: 1920, height: 1080 };
  class ImageStub {
    constructor() { this.onload = null; this.onerror = null; this.width = 0; this.height = 0; }
    set src(v) {
      this._src = v;
      this.width = imageDims.width;
      this.height = imageDims.height;
      if (this.onload) queueMicrotask(() => this.onload());
    }
    get src() { return this._src; }
  }

  const windowStub = {
    innerHeight: 900,
    _listeners: {},
    addEventListener(type, fn) { (windowStub._listeners[type] = windowStub._listeners[type] || []).push(fn); }
  };
  windowStub.ddsreel = {
    loadFolder: async (folderPath) => {
      ipcCalls.push(['loadFolder', folderPath]);
      return loadResult;
    },
    exportMp4: async (frames, fps, rotate) => {
      ipcCalls.push(['exportMp4', frames, fps, rotate]);
      return { ok: true, output: 'test-export.mp4' };
    },
    exportGif: async (frames, fps, rotate) => {
      ipcCalls.push(['exportGif', frames, fps, rotate]);
      return { ok: true, output: 'test-export.gif' };
    },
    getPathForFile: (file) => (file && typeof file.__path === 'string') ? file.__path : ''
  };

  const sandbox = {
    window: windowStub,
    document: documentStub,
    Image: ImageStub,
    getComputedStyle: () => ({ paddingLeft: '0px', paddingRight: '0px' }),
    alert: (msg) => recorded.alerts.push(msg),
    console,
    queueMicrotask,
    setTimeout
  };
  vm.createContext(sandbox);
  vm.runInContext(
    fs.readFileSync(path.join(PROJECT_ROOT, 'renderer', 'index.js'), 'utf8'),
    sandbox,
    { filename: 'renderer/index.js' }
  );

  return {
    byId, dropZone, recorded, ipcCalls,
    fire, fireDocument(type, props) {
      const event = Object.assign({ type, defaultPrevented: false, preventDefault() { event.defaultPrevented = true; } }, props || {});
      (documentStub._listeners[type] || []).slice().forEach(fn => fn(event));
      return event;
    },
    fireWindowLoad() {
      (windowStub._listeners['load'] || []).slice().forEach(fn => fn({ type: 'load' }));
    },
    makeDataTransfer,
    setLoadResult(result) { loadResult = result; },
    async flush() {
      for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve));
    }
  };
}

(async () => {
  let decode;
  let electronChild;

  try {
    console.log('=== DDSReel E2E Smoke Test ===\n');

    try {
      execFileSync(FFMPEG_PATH, ['-version'], { stdio: 'ignore' });
    } catch (err) {
      throw new Error('ffmpeg not found on PATH; install ffmpeg before running this smoke test.');
    }

    if (!TEST_FOLDER) {
      throw new Error('No test folder specified. Usage: npm test -- <path-to-dds-folder>');
    }

    const ddsFolder = path.resolve(TEST_FOLDER);
    if (!fs.existsSync(ddsFolder)) {
      throw new Error(`Test folder does not exist: ${ddsFolder}`);
    }

    const ddsFiles = fs.readdirSync(ddsFolder).filter(file => file.toLowerCase().endsWith('.dds'));
    assert.ok(ddsFiles.length > 0, `No .dds files found in ${ddsFolder}`);

    console.log(`✓ Found ${ddsFiles.length} .dds file(s) in ${ddsFolder}`);
    console.log(`✓ ffmpeg available: ${FFMPEG_PATH}\n`);

    let electronError = null;
    electronChild = runElectronApp();
    electronChild.once('error', err => {
      electronError = err;
    });
    await sleep(3000);
    assert.ifError(electronError);
    assert.strictEqual(electronChild.exitCode, null, 'Electron exited during startup');
    console.log('✓ Electron app started');

    console.log('\n--- Renderer integration (real renderer/index.js + IPC spy) ---\n');
    const harness = buildRendererHarness();
    harness.setLoadResult({
      ok: true,
      frames: [
        { index: 0, name: 'frame1.dds', pngPath: 'C:\\staged\\0.png', width: 1920, height: 1080 },
        { index: 1, name: 'frame2.dds', pngPath: 'C:\\staged\\1.png', width: 1920, height: 1080 },
        { index: 2, name: 'frame3.dds', pngPath: 'C:\\staged\\2.png', width: 1920, height: 1080 }
      ],
      errors: []
    });
    harness.fireWindowLoad();

    console.log('Test R1: load folder via IPC bridge...');
    harness.byId.folderPath.value = 'C:\\test-dds-folder';
    harness.fire(harness.byId.loadFolder, 'click');
    await harness.flush();
    assert.strictEqual(harness.ipcCalls.length, 1, 'expected exactly one loadFolder IPC call');
    assert.deepStrictEqual(harness.ipcCalls[0], ['loadFolder', 'C:\\test-dds-folder']);
    assert.strictEqual(harness.byId['frame-list'].children.length, 3, 'frame strip should render 3 items');
    console.log('  ✓ loadFolder IPC called with folder path; 3 frames rendered');

    console.log('\nTest R2: drag-drop reorder (item 0 dropped onto position 2)...');
    const items = harness.byId['frame-list'].children;
    const dragDt = harness.makeDataTransfer();
    harness.fire(items[0], 'dragstart', { dataTransfer: dragDt });
    harness.fire(items[2], 'dragover', { dataTransfer: dragDt });
    harness.fire(items[2], 'drop', { dataTransfer: dragDt });
    harness.fire(items[0], 'dragend', {});
    assert.deepStrictEqual(
      harness.byId['frame-list'].children.map(item => item.children[1].textContent),
      ['frame2.dds', 'frame3.dds', 'frame1.dds'],
      'drag-drop must reorder the frame strip'
    );
    console.log('  ✓ order is now frame2, frame3, frame1');

    console.log('\nTest R3: rotate 90 preview draw (C1 regression: draw rect from ORIGINAL dims)...');
    harness.recorded.rotate.length = 0;
    harness.recorded.drawImage.length = 0;
    harness.byId.rotate.value = '90';
    harness.fire(harness.byId.rotate, 'change');
    await harness.flush();
    assert.ok(harness.recorded.rotate.some(r => Math.abs(r - Math.PI / 2) < 1e-9),
      'ctx.rotate(PI/2) expected for 90°');
    const draw90 = harness.recorded.drawImage[harness.recorded.drawImage.length - 1];
    // Canvas 800x450 (fit-to-window), frame 1920x1080 at 90°:
    // bounds 1080x1920 -> scale = min(800/1080, 450/1920) = 0.234375.
    // Draw rect must use ORIGINAL dims * scale: 1920*0.234375=450, 1080*0.234375≈253.
    assert.ok(Math.abs(draw90.w - 450) <= 1,
      `drawImage width ${draw90.w} != ~450 (C1 regression: swapped bounds used for draw rect?)`);
    assert.ok(Math.abs(draw90.h - 253) <= 1,
      `drawImage height ${draw90.h} != ~253 (C1 regression: swapped bounds used for draw rect?)`);
    console.log('  ✓ ctx.rotate(PI/2); draw rect ~450x253 from original 1920x1080 dims');

    console.log('\nTest R4: export MP4 IPC args (displayed order + rotate as 3rd arg)...');
    harness.fire(harness.byId['export-mp4'], 'click');
    await harness.flush();
    const exportCall = harness.ipcCalls.filter(c => c[0] === 'exportMp4').pop();
    assert.ok(exportCall, 'exportMp4 IPC was never called');
    const [exportedFrames, exportedFps, exportedRotate] = exportCall.slice(1);
    // Array.from marshals the vm-realm array into this realm so deepStrictEqual
    // does not compare cross-realm Array prototypes (values are identical).
    assert.deepStrictEqual(Array.from(exportedFrames.map(f => f.name)),
      ['frame2.dds', 'frame3.dds', 'frame1.dds'],
      'export must use the displayed (drag-reordered) order');
    assert.strictEqual(exportedFps, 24);
    assert.strictEqual(exportedRotate, 90, 'rotate must be the 3rd export IPC arg');
    console.log('  ✓ exportMp4(frames in displayed order, 24, 90)');

    console.log('\nTest R5: rotate 180 preview draw (no dim swap)...');
    harness.recorded.rotate.length = 0;
    harness.recorded.drawImage.length = 0;
    harness.byId.rotate.value = '180';
    harness.fire(harness.byId.rotate, 'change');
    await harness.flush();
    assert.ok(harness.recorded.rotate.some(r => Math.abs(r - Math.PI) < 1e-9),
      'ctx.rotate(PI) expected for 180°');
    const draw180 = harness.recorded.drawImage[harness.recorded.drawImage.length - 1];
    // 180°: bounds unchanged (1920x1080) -> scale = min(800/1920, 450/1080) -> 800x450 exact fit.
    assert.ok(Math.abs(draw180.w - 800) <= 1, `drawImage width ${draw180.w} != ~800`);
    assert.ok(Math.abs(draw180.h - 450) <= 1, `drawImage height ${draw180.h} != ~450`);
    console.log('  ✓ ctx.rotate(PI); draw rect ~800x450 (no swap at 180°)');

    console.log('\nTest R6: drop-zone wiring (I1) + window-level drop prevention...');
    const dragOverEvent = harness.fire(harness.dropZone, 'dragover', { dataTransfer: harness.makeDataTransfer() });
    assert.strictEqual(dragOverEvent.defaultPrevented, true, 'drop zone dragover must preventDefault');
    assert.ok(harness.dropZone.classList.contains('dragover'), '.dragover visual state expected');
    harness.fire(harness.dropZone, 'dragleave', { relatedTarget: null });
    assert.ok(!harness.dropZone.classList.contains('dragover'), '.dragover must clear on dragleave');
    harness.fire(harness.dropZone, 'dragover', { dataTransfer: harness.makeDataTransfer() });
    const dropEvent = harness.fire(harness.dropZone, 'drop', {
      dataTransfer: harness.makeDataTransfer({ files: [{ __path: 'C:\\dropped-folder' }] })
    });
    assert.strictEqual(dropEvent.defaultPrevented, true, 'drop zone drop must preventDefault');
    assert.ok(!harness.dropZone.classList.contains('dragover'), '.dragover must clear on drop');
    await harness.flush();
    const dropLoadCall = harness.ipcCalls.filter(c => c[0] === 'loadFolder').pop();
    assert.ok(dropLoadCall, 'drop must route into the loadFolder path');
    assert.strictEqual(dropLoadCall[1], 'C:\\dropped-folder');
    assert.strictEqual(harness.byId.folderPath.value, 'C:\\dropped-folder',
      'dropped path should fill the folder input');
    assert.strictEqual(harness.fireDocument('dragover').defaultPrevented, true,
      'window-level dragover must be prevented (no navigation)');
    assert.strictEqual(harness.fireDocument('drop').defaultPrevented, true,
      'window-level drop must be prevented (no navigation)');
    console.log('  ✓ drop zone wired; dropped path routed to loadFolder; window drops prevented');

    console.log('\n--- Testing main modules directly ---\n');
    decode = require(path.join(PROJECT_ROOT, 'main/decode'));
    const encode = require(path.join(PROJECT_ROOT, 'main/encode'));

    // Snapshot pre-existing temp dirs so cleanup assertions only cover dirs this run creates.
    const preExistingTempDirs = new Set(listDdsreelTempDirs());

    console.log(`Test 1: loading DDS folder ${ddsFolder}...`);
    const loadResult = await decode.loadFolder(ddsFolder);
    assert.strictEqual(loadResult.ok, true, loadResult.error || 'DDS folder load failed');
    assert.ok(Array.isArray(loadResult.frames), 'loadFolder did not return a frames array');
    assert.ok(loadResult.frames.length > 0, 'No DDS frames could be decoded');
    if (loadResult.errors.length > 0) {
      console.warn(`  Skipped ${loadResult.errors.length} undecodable frame(s)`);
    }
    console.log(`  ✓ ${loadResult.frames.length} frame(s) loaded successfully`);

    // Exercise export with a non-default order rather than assuming input order.
    const orderedFrames = [...loadResult.frames].reverse();
    const fps = 24;

    console.log(`\nTest 2: exporting reordered MP4 (fps=${fps})...`);
    const mp4Result = await encode.exportMp4(orderedFrames, fps, OUTPUT_PATHS[0]);
    assert.strictEqual(mp4Result.ok, true, mp4Result.error || 'MP4 export failed');
    const mp4Stat = fs.statSync(OUTPUT_PATHS[0]);
    assert.ok(mp4Stat.size > 0, 'MP4 file is empty (0 bytes)');
    console.log(`  ✓ MP4 exported successfully (${mp4Stat.size} bytes)`);

    console.log(`\nTest 3: exporting reordered GIF (fps=${fps})...`);
    const gifResult = await encode.exportGif(orderedFrames, fps, OUTPUT_PATHS[1]);
    assert.strictEqual(gifResult.ok, true, gifResult.error || 'GIF export failed');
    const gifStat = fs.statSync(OUTPUT_PATHS[1]);
    assert.ok(gifStat.size > 0, 'GIF file is empty (0 bytes)');
    console.log(`  ✓ GIF exported successfully (${gifStat.size} bytes)`);

    console.log('\nTest 4: exporting reordered MP4 with rotate=90...');
    const rotatedMp4Result = await encode.exportMp4(orderedFrames, fps, OUTPUT_PATHS[2], 90);
    assert.strictEqual(rotatedMp4Result.ok, true, rotatedMp4Result.error || 'Rotated MP4 export failed');
    const rotatedMp4Stat = fs.statSync(OUTPUT_PATHS[2]);
    assert.ok(rotatedMp4Stat.size > 0, 'Rotated MP4 file is empty (0 bytes)');
    console.log(`  ✓ MP4 exported with rotate=90 (${rotatedMp4Stat.size} bytes)`);

    console.log('\nTest 5: exporting reordered GIF with rotate=270...');
    const rotatedGifResult = await encode.exportGif(orderedFrames, fps, OUTPUT_PATHS[3], 270);
    assert.strictEqual(rotatedGifResult.ok, true, rotatedGifResult.error || 'Rotated GIF export failed');
    const rotatedGifStat = fs.statSync(OUTPUT_PATHS[3]);
    assert.ok(rotatedGifStat.size > 0, 'Rotated GIF file is empty (0 bytes)');
    console.log(`  ✓ GIF exported with rotate=270 (${rotatedGifStat.size} bytes)`);

    console.log('\nTest 6: verifying temp dir cleanup...');
    // encode.js removes its ddsreel-export-* dir per export (finally block); none may remain.
    const leftoverExportDirs = listDdsreelTempDirs().filter(dir =>
      !preExistingTempDirs.has(dir) && path.basename(dir).startsWith('ddsreel-export-'));
    assert.deepStrictEqual(leftoverExportDirs, [],
      'Export temp dirs left behind: ' + leftoverExportDirs.join(', '));
    // decode.cleanupTempDirs() must remove the staged-PNG dir.
    decode.cleanupTempDirs();
    const leftoverDecodeDirs = listDdsreelTempDirs().filter(dir => !preExistingTempDirs.has(dir));
    assert.deepStrictEqual(leftoverDecodeDirs, [],
      'Decode temp dirs left behind: ' + leftoverDecodeDirs.join(', '));
    console.log('  ✓ No leftover ddsreel-* / ddsreel-export-* temp dirs');

    console.log('\n--- Non-square rotation verification ---\n');

    // 16x8 source: red field with an 8x8 blue box at top-left. Asymmetric in
    // both dimensions and orientation, so 90°/270° swap output dims and 180°
    // moves the box to the opposite corner — a missing or incorrect rotation
    // cannot pass these assertions (finding I3).
    const probeSrc = OUTPUT_PATHS[4];
    execFileSync(FFMPEG_PATH, [
      '-y', '-f', 'lavfi', '-i', 'color=c=red:s=16x8',
      '-vf', 'drawbox=x=0:y=0:w=8:h=8:color=blue:t=fill',
      '-frames:v', '1', probeSrc
    ], { stdio: 'ignore' });
    const probeFrame = { index: 0, name: 'probe.png', pngPath: probeSrc, width: 16, height: 8 };

    console.log('Test 7: non-square 16x8 MP4 at rotate=90 — dimensions must swap to 8x16...');
    const nsRot90Path = OUTPUT_PATHS[5];
    const ns90 = await encode.exportMp4([probeFrame], fps, nsRot90Path, 90);
    assert.strictEqual(ns90.ok, true, ns90.error || 'non-square 90° MP4 export failed');
    assert.deepStrictEqual(probeDimensions(nsRot90Path), { width: 8, height: 16 },
      '90° output of a 16x8 source must be 8x16');
    console.log('  ✓ 16x8 → 8x16 confirmed by dimension probe');

    console.log('\nTest 8: non-square 16x8 MP4 at rotate=180 — dims stay 16x8, blue box moves top-left → bottom-right...');
    const nsRot180Path = OUTPUT_PATHS[6];
    const ns180 = await encode.exportMp4([probeFrame], fps, nsRot180Path, 180);
    assert.strictEqual(ns180.ok, true, ns180.error || 'non-square 180° MP4 export failed');
    assert.deepStrictEqual(probeDimensions(nsRot180Path), { width: 16, height: 8 },
      '180° output of a 16x8 source must stay 16x8');
    const rgb180 = extractFirstFrameRgb(nsRot180Path);
    const px = (x, y) => {
      const off = (y * 16 + x) * 3;
      return { r: rgb180[off], g: rgb180[off + 1], b: rgb180[off + 2] };
    };
    // 180° maps source (x,y) → output (15-x, 7-y): the blue box (source
    // top-left) lands bottom-right. Tolerances absorb H.264/yuv420p color shift.
    assert.ok(px(0, 0).r > 150 && px(0, 0).b < 100,
      `180° output (0,0) expected red (source bottom-right), got ${JSON.stringify(px(0, 0))}`);
    assert.ok(px(15, 7).b > 150 && px(15, 7).r < 100,
      `180° output (15,7) expected blue (source top-left), got ${JSON.stringify(px(15, 7))}`);
    console.log('  ✓ 180° output 16x8; orientation verified via raw pixels');

    console.log('\nTest 9: verifying no temp dirs leaked from the non-square rotated exports...');
    const leftoverAfterRotations = listDdsreelTempDirs().filter(dir => !preExistingTempDirs.has(dir));
    assert.deepStrictEqual(leftoverAfterRotations, [],
      'Temp dirs left behind after rotated exports: ' + leftoverAfterRotations.join(', '));
    console.log('  ✓ no leftover temp dirs');

    console.log('\n=== Smoke Test Complete ===');
  } finally {
    if (electronChild && electronChild.exitCode === null && !electronChild.killed) {
      electronChild.kill();
    }
    if (decode) {
      decode.cleanupTempDirs();
    }
    for (const outputPath of OUTPUT_PATHS) {
      try {
        fs.rmSync(outputPath, { force: true });
      } catch (err) {
        console.error(`Failed to remove ${outputPath}: ${err.message}`);
      }
    }
  }
})().catch(err => {
  console.error(`❌ ${err.message}`);
  if (err.stack) console.error(err.stack);
  process.exit(1);
});
