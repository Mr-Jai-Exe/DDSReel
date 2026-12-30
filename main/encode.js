const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const os = require('os');

// Resolve package.json relative to this module's location
const PACKAGE_JSON_PATH = path.resolve(__dirname, '..', 'package.json');

const ALLOWED_ROTATIONS = [0, 90, 180, 270];
const FPS_MIN = 1;
const FPS_MAX = 120;
const FPS_DEFAULT = 24;

/** Accept only finite numbers; NaN/Infinity/strings become the fallback. */
function clampNumber(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.min(max, Math.max(min, n));
  // FPS is passed to `-framerate`; keep it an integer string.
  return Math.round(clamped);
}

/** Only 0/90/180/270 are meaningful to buildTransposePrefix. */
function sanitizeRotation(rotate) {
  return ALLOWED_ROTATIONS.includes(rotate) ? rotate : 0;
}

/**
 * The output path comes from a user-driven save dialog. A compromised
 * renderer could still call the IPC handler directly with an arbitrary
 * string, so require an absolute path with no NUL bytes and no shell-
 * meaningful characters before it reaches ffmpeg (SEC-2).
 */
function sanitizeOutputPath(outPath) {
  if (typeof outPath !== 'string' || outPath.length === 0 || outPath.length > 4096) {
    throw new Error('Invalid output path.');
  }
  if (outPath.includes('\0')) {
    throw new Error('Invalid output path.');
  }
  // On Windows, absolute paths must start with a drive letter (C:, D:, etc.).
  // Reject Unix-absolute paths like /tmp/evil.exe before path.resolve() makes
  // them C:\tmp\evil.exe, and reject relative paths that lack a drive letter.
  if (!/^[a-zA-Z]:/.test(outPath)) {
    throw new Error('Output path must be absolute.');
  }
  const resolved = path.resolve(outPath);
  if (!path.isAbsolute(resolved)) {
    throw new Error('Output path must be absolute.');
  }
  // Double-check nothing shell-special slipped through on any platform.
  // NOTE: backslash is a valid Windows path separator; only truly dangerous
  // shell metacharacters are blocked.
  if (/[&|;`$"<>]/.test(resolved)) {
    throw new Error('Output path contains unsupported characters.');
  }
  return resolved;
}

function runFfmpeg(ffmpegPath, args) {
  return new Promise((resolve, reject) => {
    const ffmpeg = spawn(ffmpegPath, args, { windowsHide: true });
    let stderr = '';

    ffmpeg.stderr.on('data', (data) => {
      stderr += data.toString();
    });
    ffmpeg.once('error', reject);
    ffmpeg.once('close', (code) => resolve({ code, stderr }));
  });
}

function cleanupTempDir(tempDir) {
  try {
    fs.rmSync(tempDir, { recursive: true, force: true });
  } catch (err) {
    console.error('Failed to clean up export temp dir ' + tempDir + ':', err);
  }
}

/**
 * Build the ffmpeg transpose filter prefix for a given rotation angle.
 * Returns empty string for 0, transpose filters for 90/180/270 (degrees CW).
 * Trailing comma included so it can be prepended to other filters.
 * `rotate` must already be sanitized to 0/90/180/270.
 */
function buildTransposePrefix(rotate) {
  switch (rotate) {
    case 90:  return 'transpose=1,';
    case 180: return 'transpose=1,transpose=1,';
    case 270: return 'transpose=2,';
    default:  return '';
  }
}

/**
 * Compute even width/height after rotation.
 * 90 and 270 swap dimensions; all values are rounded up to even for yuv420p.
 * A 0 dimension (unknown) is replaced with 2 so the filter stays syntactically
 * valid; ffmpeg then uses the input's real size.
 */
function computeEvenDims(width, height, rotate) {
  let w = (Number.isFinite(width) && width > 0) ? Math.floor(width) : 2;
  let h = (Number.isFinite(height) && height > 0) ? Math.floor(height) : 2;
  if (rotate === 90 || rotate === 270) {
    [w, h] = [h, w];
  }
  return {
    evenWidth: Math.ceil(w / 2) * 2,
    evenHeight: Math.ceil(h / 2) * 2,
  };
}

/** Pre-flight validation shared by both export entry points. */
function prepareExport(frames, fps, outPath, rotate) {
  if (!Array.isArray(frames) || frames.length === 0) {
    return { error: 'No frames to export' };
  }
  const safeFps = clampNumber(fps, FPS_DEFAULT, FPS_MIN, FPS_MAX);
  const safeRotate = sanitizeRotation(rotate);
  let outFilePath;
  try {
    outFilePath = sanitizeOutputPath(outPath);
  } catch (err) {
    return { error: err.message };
  }
  return { safeFps, safeRotate, outFilePath };
}

/**
 * Run ffmpeg export to MP4 (H.264).
 * -frames: ordered frame list { pngPath, width, height }
 * -fps: frames per second (clamped to 1..120)
 * -outPath: output MP4 file path (absolute)
 * -rotate: rotation in degrees clockwise (0, 90, 180, 270)
 */
async function exportMp4(frames, fps, outPath, rotate) {
  const prepared = prepareExport(frames, fps, outPath, rotate);
  if (prepared.error) {
    console.error('exportMp4 rejected input: ' + prepared.error);
    return { ok: false, error: prepared.error };
  }
  const { safeFps, safeRotate, outFilePath } = prepared;

  let tempDir;
  try {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ddsreel-export-'));
  } catch (err) {
    console.error('exportMp4 failed to create temp dir:', err);
    return { ok: false, error: 'Failed to create temporary storage: ' + err.message };
  }

  try {
    // Stage frames in ordered export order as %04d.png
    for (let i = 0; i < frames.length; i++) {
      const srcFrame = frames[i];
      const dstPath = path.join(tempDir, String(i + 1).padStart(4, '0') + '.png');

      if (!fs.existsSync(srcFrame.pngPath)) {
        console.error('Source PNG not found: ' + srcFrame.pngPath);
        return { ok: false, error: 'Source PNG not found: ' + srcFrame.pngPath };
      }
      fs.copyFileSync(srcFrame.pngPath, dstPath);
    }

    // Get ffmpeg path from package.json config, fallback to 'ffmpeg' on PATH
    const pkg = require(PACKAGE_JSON_PATH);
    const ffmpegPath = pkg.ffmpeg || 'ffmpeg';

    // Rotate and pad/crop up to even dimensions for H.264 yuv420p
    const firstFrame = frames[0];
    const transposePrefix = buildTransposePrefix(safeRotate);
    const { evenWidth, evenHeight } = computeEvenDims(firstFrame.width, firstFrame.height, safeRotate);
    const scaleFilter = `scale=${evenWidth}:${evenHeight}`;
    const filterChain = `${transposePrefix}${scaleFilter}`;

    const { code, stderr } = await runFfmpeg(ffmpegPath, [
      '-y',
      '-framerate', String(safeFps),
      '-i', path.join(tempDir, '%04d.png'),
      '-c:v', 'libx264',
      '-pix_fmt', 'yuv420p',
      '-vf', filterChain,
      outFilePath
    ]);

    if (code !== 0) {
      console.error('ffmpeg exited with code ' + code + ' for MP4, stderr: ' + stderr.substring(0, 500));
      return { ok: false, error: 'ffmpeg failed', stderr };
    }

    return { ok: true, output: outFilePath };
  } catch (err) {
    console.error('exportMp4 error:', err);
    return { ok: false, error: err.message };
  } finally {
    cleanupTempDir(tempDir);
  }
}

/**
 * Run ffmpeg export to animated GIF (two-pass: palettegen then paletteuse).
 * -frames: ordered frame list { pngPath, width, height }
 * -fps: frames per second (clamped to 1..120)
 * -outPath: output GIF file path (absolute)
 * -rotate: rotation in degrees clockwise (0, 90, 180, 270)
 */
async function exportGif(frames, fps, outPath, rotate) {
  const prepared = prepareExport(frames, fps, outPath, rotate);
  if (prepared.error) {
    console.error('exportGif rejected input: ' + prepared.error);
    return { ok: false, error: prepared.error };
  }
  const { safeFps, safeRotate, outFilePath } = prepared;

  let tempDir;
  try {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ddsreel-export-'));
  } catch (err) {
    console.error('exportGif failed to create temp dir:', err);
    return { ok: false, error: 'Failed to create temporary storage: ' + err.message };
  }
  const palettePath = path.join(tempDir, 'palette.png');

  try {
    // Stage frames in ordered export order as %04d.png
    for (let i = 0; i < frames.length; i++) {
      const srcFrame = frames[i];
      const dstPath = path.join(tempDir, String(i + 1).padStart(4, '0') + '.png');

      if (!fs.existsSync(srcFrame.pngPath)) {
        console.error('Source PNG not found: ' + srcFrame.pngPath);
        return { ok: false, error: 'Source PNG not found: ' + srcFrame.pngPath };
      }
      fs.copyFileSync(srcFrame.pngPath, dstPath);
    }

    // Get ffmpeg path from package.json config, fallback to 'ffmpeg' on PATH
    const pkg = require(PACKAGE_JSON_PATH);
    const ffmpegPath = pkg.ffmpeg || 'ffmpeg';

    const firstFrame = frames[0];
    const transposePrefix = buildTransposePrefix(safeRotate);
    const { evenWidth, evenHeight } = computeEvenDims(firstFrame.width, firstFrame.height, safeRotate);
    const scaleFilter = `scale=${evenWidth}:${evenHeight}`;
    const filterChain = `${transposePrefix}${scaleFilter}`;

    const firstPass = await runFfmpeg(ffmpegPath, [
      '-y',
      '-framerate', String(safeFps),
      '-i', path.join(tempDir, '%04d.png'),
      '-vf', `${filterChain},palettegen`,
      palettePath
    ]);

    if (firstPass.code !== 0) {
      console.error('First pass ffmpeg (palettegen) exited with code ' + firstPass.code
        + ', stderr: ' + firstPass.stderr.substring(0, 500));
      return { ok: false, error: 'palettegen failed', stderr: firstPass.stderr };
    }

    const secondPass = await runFfmpeg(ffmpegPath, [
      '-y',
      '-framerate', String(safeFps),
      '-i', path.join(tempDir, '%04d.png'),
      '-i', palettePath,
      '-c:v', 'gif',
      '-loop', '0',
      '-filter_complex', `[0:v]${filterChain}[scaled];[scaled][1:v]paletteuse`,
      outFilePath
    ]);

    if (secondPass.code !== 0) {
      console.error('Second pass ffmpeg (paletteuse) exited with code ' + secondPass.code
        + ', stderr: ' + secondPass.stderr.substring(0, 500));
      return { ok: false, error: 'paletteuse failed', stderr: secondPass.stderr };
    }

    return { ok: true, output: outFilePath };
  } catch (err) {
    console.error('exportGif error:', err);
    return { ok: false, error: err.message };
  } finally {
    cleanupTempDir(tempDir);
  }
}

// Exported for tests (tests/security.test.js); not part of the app API.
module.exports = { exportMp4, exportGif };

/** Exported for tests (not part of the app API). */
exports._internal = { clampNumber, sanitizeRotation, sanitizeOutputPath, computeEvenDims };
