const fs = require('fs');
const path = require('path');
const { execFileSync, spawn } = require('child_process');
const os = require('os');

// Resolve package.json relative to this module's location
const PACKAGE_JSON_PATH = path.resolve(__dirname, '..', 'package.json');

/**
 * Probe ffmpeg for dimensions of a PNG file.
 */
function probeDimensionsPng(ffmpegPath, pngPath) {
  try {
    const output = execFileSync(
      ffmpegPath + ' -i "' + pngPath + '" -select_streams v:0 ' +
      '-show_entries stream=width,height -of csv=p=0 -v quiet',
      [],
      { maxBuffer: 10 * 1024 * 1024 }
    ).toString().trim();

    if (!output) return { width: 0, height: 0 };

    const parts = output.split(',').map(s => parseInt(s.trim(), 10));
    if (parts.length >= 2) {
      return { width: parts[0], height: parts[1] };
    }
    return { width: 0, height: 0 };
  } catch (err) {
    console.error('FFmpeg probe failed for ' + pngPath + ':', err.message);
    return { width: 0, height: 0 };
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

      // Copy the PNG file to the export staging dir
      if (fs.existsSync(srcFrame.pngPath)) {
        fs.copyFileSync(srcFrame.pngPath, dstPath);
      } else {
        console.error('Source PNG not found: ' + srcFrame.pngPath);
        return { ok: false, error: 'Source PNG not found: ' + srcFrame.pngPath };
      }
    }

    // Get ffmpeg path from package.json config, fallback to 'ffmpeg' on PATH
    const pkg = require(PACKAGE_JSON_PATH);
    const ffmpegPath = pkg.ffmpeg || 'ffmpeg';

    // Get dimensions from the first frame; handle odd dimensions with scale filter
    const firstFrame = frames[0];
    let width = firstFrame.width || 0;
    let height = firstFrame.height || 0;

    // Pad/crop to even dimensions for H.264 yuv420p
    const evenWidth = Math.floor(width / 2) * 2;
    const evenHeight = Math.floor(height / 2) * 2;
    const scaleFilter = `${evenWidth}:${evenHeight}`;

    const outFilePath = outPath || path.join(__dirname, '..', 'export.mp4');

    return new Promise((resolve, reject) => {
      const ffmpeg = spawn(ffmpegPath, [
        '-framerate', String(fps),
        '-i', path.join(tempDir, '%04d.png'),
        '-c:v', 'libx264',
        '-pix_fmt', 'yuv420p',
        '-vf', `scale=${scaleFilter}`,
        outFilePath
      ]);

      let stderr = '';
      ffmpeg.stderr.on('data', (data) => {
        stderr += data.toString();
      });

      ffmpeg.on('close', (code) => {
        // Clean up temp dir
        try {
          fs.rmSync(tempDir, { recursive: true, force: true });
        } catch (e) {
          console.error('Failed to clean up export temp dir:', e);
        }

        if (code === 0) {
          resolve({ ok: true, output: outFilePath });
        } else {
          console.error('ffmpeg exited with code ' + code + ' for MP4, stderr: ' + stderr.substring(0, 500));
          resolve({ ok: false, error: 'ffmpeg failed', stderr });
        }
      });

      ffmpeg.on('error', (err) => {
        // Clean up temp dir on error
        try {
          fs.rmSync(tempDir, { recursive: true, force: true });
        } catch (e) {
          console.error('Failed to clean up export temp dir on error:', e);
        }
        reject(err);
      });
    });
  } catch (err) {
    // Clean up if temp dir was created
    if (tempDir && fs.existsSync(tempDir)) {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch (e) {
        console.error('Failed to clean up temp dir:', e);
      }
    }
    console.error('exportMp4 error:', err);
    return { ok: false, error: err.message };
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

      if (fs.existsSync(srcFrame.pngPath)) {
        fs.copyFileSync(srcFrame.pngPath, dstPath);
      } else {
        console.error('Source PNG not found: ' + srcFrame.pngPath);
        return { ok: false, error: 'Source PNG not found: ' + srcFrame.pngPath };
      }
    }

    // Get ffmpeg path from package.json config, fallback to 'ffmpeg' on PATH
    const pkg = require(PACKAGE_JSON_PATH);
    const ffmpegPath = pkg.ffmpeg || 'ffmpeg';

    // Get dimensions from the first frame; handle odd dimensions
    const firstFrame = frames[0];
    let width = firstFrame.width || 0;
    let height = firstFrame.height || 0;

    // Scale to even dimensions for palettegen
    const evenWidth = Math.floor(width / 2) * 2;
    const evenHeight = Math.floor(height / 2) * 2;

    const outFilePath = outPath || path.join(__dirname, '..', 'export.gif');

    return new Promise((resolve, reject) => {
      // First pass: generate palette from the first frame (or all frames)
      const ffmpeg1 = spawn(ffmpegPath, [
        '-framerate', String(fps),
        '-i', path.join(tempDir, '%04d.png'),
        '-vf', 'palettegen',
        '-o', palettePath
      ]);

      let stderr1 = '';
      ffmpeg1.stderr.on('data', (data) => {
        stderr1 += data.toString();
      });

      ffmpeg1.on('close', (code1) => {
        if (code1 !== 0) {
          console.error('First pass ffmpeg (palettegen) exited with code ' + code1 + ', stderr: ' + stderr1.substring(0, 500));
          // Clean up
          try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (e) { console.error('Cleanup error:', e); }
          return resolve({ ok: false, error: 'palettegen failed' });
        }

        // Second pass: use palette to create GIF
        const filter = `paletteuse=${palettePath}`;
        const ffmpeg2 = spawn(ffmpegPath, [
          '-framerate', String(fps),
          '-i', path.join(tempDir, '%04d.png'),
          '-c:v', 'gif',
          '-loop', '0',
          '-vf', filter
        ]);

        let stderr2 = '';
        ffmpeg2.stderr.on('data', (data) => {
          stderr2 += data.toString();
        });

        ffmpeg2.on('close', (code2) => {
          // Clean up temp dir
          try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (e) { console.error('Cleanup error:', e); }

          if (code2 === 0) {
            resolve({ ok: true, output: outFilePath });
          } else {
            console.error('Second pass ffmpeg (paletteuse) exited with code ' + code2 + ', stderr: ' + stderr2.substring(0, 500));
            resolve({ ok: false, error: 'paletteuse failed' });
          }
        });

        ffmpeg2.on('error', (err) => {
          try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (e) { console.error('Cleanup error:', e); }
          reject(err);
        });
      });

      ffmpeg1.on('error', (err) => {
        try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (e) { console.error('Cleanup error:', e); }
        reject(err);
      });
    });
  } catch (err) {
    if (tempDir && fs.existsSync(tempDir)) {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (e) { console.error('Cleanup error:', e); }
    }
    console.error('exportGif error:', err);
    return { ok: false, error: err.message };
  }
}

module.exports = { exportMp4, exportGif };