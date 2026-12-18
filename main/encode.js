const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const os = require('os');

// Resolve package.json relative to this module's location
const PACKAGE_JSON_PATH = path.resolve(__dirname, '..', 'package.json');

function runFfmpeg(ffmpegPath, args) {
  return new Promise((resolve, reject) => {
    const ffmpeg = spawn(ffmpegPath, args);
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
 */
function computeEvenDims(width, height, rotate) {
  let w = width || 0;
  let h = height || 0;
  if (rotate === 90 || rotate === 270) {
    [w, h] = [h, w];
  }
  return {
    evenWidth: Math.ceil(w / 2) * 2,
    evenHeight: Math.ceil(h / 2) * 2,
  };
}

/**
 * Run ffmpeg export to MP4 (H.264).
 * -_frames: ordered frame list { pngPath, width, height }
 * -fps: frames per second
 * -outPath: output MP4 file path
 * -rotate: rotation in degrees clockwise (0, 90, 180, 270)
 */
async function exportMp4(frames, fps, outPath, rotate) {
  if (frames.length === 0) {
    console.error('No frames to export for MP4');
    return { ok: false, error: 'No frames to export' };
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ddsreel-export-'));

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
    const transposePrefix = buildTransposePrefix(rotate);
    const { evenWidth, evenHeight } = computeEvenDims(firstFrame.width, firstFrame.height, rotate);
    const scaleFilter = `scale=${evenWidth}:${evenHeight}`;
    const filterChain = `${transposePrefix}${scaleFilter}`;
    const outFilePath = outPath || path.join(__dirname, '..', 'export.mp4');

    const { code, stderr } = await runFfmpeg(ffmpegPath, [
      '-y',
      '-framerate', String(fps),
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
 * -_frames: ordered frame list { pngPath, width, height }
 * -fps: frames per second
 * -outPath: output GIF file path
 * -rotate: rotation in degrees clockwise (0, 90, 180, 270)
 */
async function exportGif(frames, fps, outPath, rotate) {
  if (frames.length === 0) {
    console.error('No frames to export for GIF');
    return { ok: false, error: 'No frames to export' };
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ddsreel-export-'));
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
    const transposePrefix = buildTransposePrefix(rotate);
    const { evenWidth, evenHeight } = computeEvenDims(firstFrame.width, firstFrame.height, rotate);
    const scaleFilter = `scale=${evenWidth}:${evenHeight}`;
    const filterChain = `${transposePrefix}${scaleFilter}`;
    const outFilePath = outPath || path.join(__dirname, '..', 'export.gif');

    const firstPass = await runFfmpeg(ffmpegPath, [
      '-y',
      '-framerate', String(fps),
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
      '-framerate', String(fps),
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

module.exports = { exportMp4, exportGif };
