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
 * Run ffmpeg export to MP4 (H.264).
 * -_frames: ordered frame list { pngPath, width, height }
 * -fps: frames per second
 * -outPath: output MP4 file path
 */
async function exportMp4(frames, fps, outPath) {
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

    // Pad/crop up to even dimensions for H.264 yuv420p
    const firstFrame = frames[0];
    const evenWidth = Math.ceil((firstFrame.width || 0) / 2) * 2;
    const evenHeight = Math.ceil((firstFrame.height || 0) / 2) * 2;
    const scaleFilter = `${evenWidth}:${evenHeight}`;
    const outFilePath = outPath || path.join(__dirname, '..', 'export.mp4');

    const { code, stderr } = await runFfmpeg(ffmpegPath, [
      '-y',
      '-framerate', String(fps),
      '-i', path.join(tempDir, '%04d.png'),
      '-c:v', 'libx264',
      '-pix_fmt', 'yuv420p',
      '-vf', `scale=${scaleFilter}`,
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
 */
async function exportGif(frames, fps, outPath) {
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
    const evenWidth = Math.ceil((firstFrame.width || 0) / 2) * 2;
    const evenHeight = Math.ceil((firstFrame.height || 0) / 2) * 2;
    const scaleFilter = `scale=${evenWidth}:${evenHeight}`;
    const outFilePath = outPath || path.join(__dirname, '..', 'export.gif');

    const firstPass = await runFfmpeg(ffmpegPath, [
      '-y',
      '-framerate', String(fps),
      '-i', path.join(tempDir, '%04d.png'),
      '-vf', `${scaleFilter},palettegen`,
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
      '-filter_complex', `[0:v]${scaleFilter}[scaled];[scaled][1:v]paletteuse`,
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
