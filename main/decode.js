const fs = require('fs');
const path = require('path');
const { execFileSync, spawn } = require('child_process');
const os = require('os');

// Resolve package.json relative to this module's location
// Module is at <project>/main/decode.js, so package.json is at <project>/package.json
const PACKAGE_JSON_PATH = path.resolve(__dirname, '..', 'package.json');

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

/**
 * Probe ffmpeg for DDS width and height using stream info
 * Uses a single-line execFileSync call to avoid parsing issues
 */
function probeDimensionsSync(ffmpegPath, ddsPath) {
  try {
    const output = execFileSync(
      ffmpegPath + ' -i "' + ddsPath + '" -select_streams v:0 ' +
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
    console.error('FFmpeg probe failed for ' + ddsPath + ':', err.message);
    return { width: 0, height: 0 };
  }
}

/**
 * Decode a single DDS frame to a temp PNG using ffmpeg image2pipe.
 * Pipes ffmpeg stdout to a file, then parses the PNG header for dimensions.
 */
async function decodeFrameToPng(ffmpegPath, ddsPath, pngPath) {
  return new Promise((resolve, reject) => {
    const ffmpeg = spawn(ffmpegPath, [
      '-i', ddsPath,
      '-f', 'image2pipe',
      '-vcodec', 'png',
      '-'
    ]);

    let stderr = '';

    ffmpeg.stderr.on('data', (data) => {
      stderr += data.toString();
    });

    // Pipe stdout to a write stream that saves to the PNG file
    const writeStream = fs.createWriteStream(pngPath);

    ffmpeg.stdout.on('data', (data) => {
      writeStream.write(data);
    });

    ffmpeg.on('close', (code) => {
      writeStream.end();

      if (code !== 0) {
        console.error('ffmpeg exited with code ' + code + ' for ' + ddsPath + ', stderr: ' + stderr.substring(0, 200));
      }

      // Check if the PNG file was created and has content
      try {
        const stat = fs.statSync(pngPath);
        if (stat.size > 0) {
          // Parse PNG header to extract width and height
          // PNG header: 8-byte signature (89 50 4e 47 0d 0a 1a 0a),
          // width at bytes 16-19 (4 bytes, big-endian),
          // height at bytes 20-23 (4 bytes, big-endian)
          const pngData = fs.readFileSync(pngPath);
          if (pngData.length >= 24 &&
            pngData[0] === 0x89 && pngData[1] === 0x50 && pngData[2] === 0x4e && pngData[3] === 0x47) {
            const width = pngData.readInt32BE(16);
            const height = pngData.readInt32BE(20);
            resolve({ pngPath, width, height });
          } else {
            resolve({ pngPath, width: 0, height: 0 });
          }
        } else {
          resolve({ pngPath, width: 0, height: 0 });
        }
      } catch (e) {
        resolve({ pngPath, width: 0, height: 0 });
      }
    });

    ffmpeg.on('error', (err) => {
      console.error('ffmpeg spawn error for ' + ddsPath + ':', err);
      reject(err);
    });
  });
}

/**
 * Load a folder of .dds files and decode each to a temp PNG.
 *
 * @param {string} folderPath - Path to folder containing .dds files
 * @returns {Promise<Array<{index: number, name: string, pngPath: string, width: number, height: number}>>}
 *         Array of frame metadata, indexed sequentially starting from 0.
 *         Corrupt/undecodable frames are skipped with a console error.
 */
async function loadFolder(folderPath) {
  let files;
  try {
    files = fs.readdir(folderPath);
  } catch (err) {
    console.error('Failed to read folder ' + folderPath + ':', err);
    return [];
  }

  // Filter .dds files (case-insensitive)
  const ddsFiles = files.filter(f => f.toLowerCase().endsWith('.dds'));

  if (ddsFiles.length === 0) {
    return [];
  }

  // Natural sort by filename (frame10 after frame9, not before frame2)
  ddsFiles.sort(naturalCompare);

  // Get temp directory for staged PNGs
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ddsreel-'));

  // Get ffmpeg path from package.json config, fallback to 'ffmpeg' on PATH
  const pkg = require(PACKAGE_JSON_PATH);
  const ffmpegPath = pkg.ffmpeg || 'ffmpeg';

  // Verify ffmpeg is available
  try {
    execFileSync(ffmpegPath + ' -version', [], { maxBuffer: 10 * 1024 * 1024 });
  } catch (err) {
    console.error('ffmpeg not found on PATH or configured in package.json. '
      + 'DDS loading will not work. Place ffmpeg on PATH or set "ffmpeg" in package.json.');
    return [];
  }

  const frames = [];

  for (let i = 0; i < ddsFiles.length; i++) {
    const name = ddsFiles[i];
    const filePath = path.join(folderPath, name);
    const pngPath = path.join(tempDir, String(i).padStart(4, '0') + '.png');

    try {
      // Probe dimensions from the DDS file
      const { width, height } = probeDimensionsSync(ffmpegPath, filePath);

      // Decode the DDS frame to a temp PNG via ffmpeg image2pipe
      await decodeFrameToPng(ffmpegPath, filePath, pngPath);

      frames.push({
        index: i,
        name,
        pngPath: path.resolve(pngPath),
        width,
        height
      });
    } catch (err) {
      console.error('Failed to decode DDS frame "' + name + '":', err);
      // Skip this frame, continue with the rest
    }
  }

  return frames;
}

module.exports = { loadFolder };
