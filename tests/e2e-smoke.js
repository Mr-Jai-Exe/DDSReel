/**
 * End-to-end smoke test for DDSReel.
 *
 * Exercises app startup, DDS loading, reordered export to MP4 and GIF (unrotated),
 * rotated exports (MP4 at 90°, GIF at 270°), and temp-dir cleanup.
 * Requires ffmpeg on PATH and a folder of decodable .dds files. Missing fixtures,
 * startup failures, and export failures all produce a non-zero exit status.
 */

const assert = require('assert');
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_FOLDER = process.argv[2] || null;
const PROJECT_ROOT = path.resolve(__dirname, '..');
const OUTPUT_PATHS = [
  path.join(PROJECT_ROOT, 'test-export.mp4'),
  path.join(PROJECT_ROOT, 'test-export.gif'),
  path.join(PROJECT_ROOT, 'test-export-rotated-90.mp4'),
  path.join(PROJECT_ROOT, 'test-export-rotated-270.gif')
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
