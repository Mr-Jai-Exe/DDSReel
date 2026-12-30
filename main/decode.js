const fs = require('fs');
const path = require('path');
const { execFileSync, spawn } = require('child_process');
const { pipeline } = require('stream/promises');
const os = require('os');

// Resolve package.json relative to this module's location
// Module is at <project>/main/decode.js, so package.json is at <project>/package.json
const PACKAGE_JSON_PATH = path.resolve(__dirname, '..', 'package.json');
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const tempDirs = new Set();
// Root of every decode-staged temp dir this session (SEC-1). Frame paths
// coming back from the renderer are validated against this directory in
// main/validate.js before being copied or handed to ffmpeg.
let stagedRoot = null;

/** App-owned directory that all staged frame PNGs live under. */
function getStagedRoot() {
  return stagedRoot || path.join(os.tmpdir(), 'ddsreel-decoded-none');
}

/**
 * Natural sort comparison - sorts frame1, frame2, frame10 correctly
 * (frame10 after frame9, not lexical frame10 before frame2)
 */
function naturalCompare(a, b) {
  const aSplit = a.match(/(\d+|\D+)/g) || [a];
  const bSplit = b.match(/(\d+|\D+)/g) || [b];

  const len = Math.min(aSplit.length, bSplit.length);
  for (let i = 0; i < len; i++) {
    const aa = aSplit[i];
    const bb = bSplit[i];

    const aNum = parseInt(aa, 10);
    const bNum = parseInt(bb, 10);

    if (!isNaN(aNum) && !isNaN(bNum)) {
      if (aNum < bNum) return -1;
      if (aNum > bNum) return 1;
    } else {
      const comparison = aa.localeCompare(bb);
      if (comparison !== 0) return comparison;
    }
  }

  // If all compared parts are equal, shorter string comes first
  return aSplit.length !== bSplit.length ? aSplit.length - bSplit.length : 0;
}

/** Remove decoded temporary PNGs that are no longer needed. */
function cleanupTempDirs() {
  for (const tempDir of tempDirs) {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
      tempDirs.delete(tempDir);
    } catch (err) {
      console.error('Failed to clean up decode temp dir ' + tempDir + ':', err);
    }
  }
  stagedRoot = null;
}

/**
 * Run `ffmpeg -version` and return true when it exits cleanly.
 * { windowsHide: true } avoids spawning a visible console host on Windows.
 */
function probeFfmpeg(ffmpegPath) {
  try {
    execFileSync(ffmpegPath, ['-version'], { stdio: 'ignore', windowsHide: true });
    return true;
  } catch (err) {
    return false;
  }
}

/**
 * Decode a single DDS frame to a temp PNG using ffmpeg image2pipe.
 * Pipes ffmpeg stdout to a file, then parses the PNG header for dimensions.
 *
 * The old implementation had a race condition where both `ffmpeg.once('close')`
 * and `pipeline()` were resolving/rejecting promises independently, which could
 * cause hangs or double-resolutions. This version simplifies to: run ffmpeg,
 * wait for it to exit, then verify the output file.
 */
async function decodeFrameToPng(ffmpegPath, ddsPath, pngPath) {
  return new Promise((resolve, reject) => {
    const ffmpeg = spawn(ffmpegPath, [
      '-i', ddsPath,
      '-frames:v', '1',
      '-f', 'image2pipe',
      '-vcodec', 'png',
      '-'
    ], { windowsHide: true });

    let stderr = '';
    let exited = false;

    ffmpeg.stderr.on('data', (data) => {
      stderr += data.toString();
    });

    ffmpeg.once('error', (err) => {
      if (!exited) {
        exited = true;
        reject(new Error('ffmpeg spawning error for ' + ddsPath + ': ' + err.message));
      }
    });

    ffmpeg.once('close', (code) => {
      if (exited) return;
      exited = true;

      if (code !== 0) {
        // ffmpeg failed - return the stderr for debugging
        reject(new Error(
          'ffmpeg exited with code ' + code + ' for ' + ddsPath
          + (stderr ? ': ' + stderr.substring(0, 300) : '')
        ));
        return;
      }

      // Check that the output file exists and has a valid PNG signature
      fs.access(pngPath, fs.constants.F_OK, (err) => {
        if (err) {
          reject(new Error('ffmpeg did not produce output file for ' + ddsPath));
          return;
        }
        fs.readFile(pngPath, (readErr, pngData) => {
          if (readErr) {
            reject(new Error('Failed to read generated PNG for ' + ddsPath + ': ' + readErr.message));
            return;
          }
          if (pngData.length < 24 || !pngData.subarray(0, 8).equals(PNG_SIGNATURE)) {
            reject(new Error('ffmpeg produced an invalid or empty PNG for ' + ddsPath));
            return;
          }

          const width = pngData.readUInt32BE(16);
          const height = pngData.readUInt32BE(20);
          if (width === 0 || height === 0) {
            reject(new Error('ffmpeg produced a PNG with invalid dimensions for ' + ddsPath));
            return;
          }

          resolve({ pngPath, width, height });
        });
      });
    });

    // Write ffmpeg stdout to the PNG file
    const writeStream = fs.createWriteStream(pngPath);
    ffmpeg.stdout.on('data', (data) => {
      // stream consumption keeps ffmpeg pipeline flowing
      writeStream.write(data);
    });

    ffmpeg.stdout.on('end', () => {
      // stdout ended; close the write stream and wait for ffmpeg to exit
      writeStream.end();
    });

    // ffmpeg might have no stdout in some configurations; still wait for close
  });
}

/**
 * Load a folder of .dds files and decode each to a temp PNG.
 * Corrupt frames are skipped; their errors are returned for display in the renderer.
 *
 * @returns {Promise<{ok: boolean, frames: Array, errors: string[], error?: string}>}
 */
async function loadFolder(folderPath) {
  // A new load replaces every previously decoded frame.
  cleanupTempDirs();

  if (typeof folderPath !== 'string' || !folderPath.trim()) {
    return { ok: false, frames: [], errors: [], error: 'Invalid folder path.' };
  }

  let files;
  try {
    files = fs.readdirSync(folderPath);
  } catch (err) {
    console.error('Failed to read folder ' + folderPath + ':', err);
    return { ok: false, frames: [], errors: [], error: 'Failed to read folder: ' + err.message };
  }

  // Filter .dds files (case-insensitive)
  const ddsFiles = files.filter(f => f.toLowerCase().endsWith('.dds'));

  if (ddsFiles.length === 0) {
    return { ok: true, frames: [], errors: [] };
  }

  // Natural sort by filename (frame10 after frame9, not before frame2)
  ddsFiles.sort(naturalCompare);

  // Get ffmpeg path from package.json config, fallback to 'ffmpeg' on PATH
  const pkg = require(PACKAGE_JSON_PATH);
  const ffmpegPath = pkg.ffmpeg || 'ffmpeg';

  // Verify ffmpeg is available
  if (!probeFfmpeg(ffmpegPath)) {
    const message = 'ffmpeg was not found. Place ffmpeg on PATH or set "ffmpeg" in package.json.';
    console.error(message);
    return { ok: false, frames: [], errors: [], error: message };
  }

  let tempDir;
  try {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ddsreel-'));
    tempDirs.add(tempDir);
    // Realpath: on macOS/Linux the tmpdir itself may be a symlink.
    stagedRoot = fs.realpathSync(tempDir);
  } catch (err) {
    console.error('Failed to create decode temp dir:', err);
    return { ok: false, frames: [], errors: [], error: 'Failed to create temporary storage: ' + err.message };
  }

  const frames = [];
  const errors = [];

  for (let i = 0; i < ddsFiles.length; i++) {
    const name = ddsFiles[i];
    const filePath = path.join(folderPath, name);
    const pngPath = path.join(tempDir, String(i).padStart(4, '0') + '.png');

    try {
      const decoded = await decodeFrameToPng(ffmpegPath, filePath, pngPath);
      frames.push({
        index: i,
        name,
        pngPath: path.resolve(decoded.pngPath),
        width: decoded.width,
        height: decoded.height
      });
    } catch (err) {
      const message = 'Failed to decode DDS frame "' + name + '": ' + err.message;
      console.error(message);
      errors.push(message);
    }
  }

  if (frames.length === 0) {
    cleanupTempDirs();
    return {
      ok: false,
      frames: [],
      errors,
      error: 'No DDS frames could be decoded.'
    };
  }

  return { ok: true, frames, errors };
}

module.exports = { loadFolder, cleanupTempDirs, getStagedRoot };
