const fs = require('fs');
const path = require('path');

/**
 * Path validation for renderer-supplied frame lists (SEC-1).
 *
 * The renderer sends back the frame list it received from `dds:loadFolder`.
 * A compromised or buggy renderer could send arbitrary paths (e.g. a private
 * key, another user's files, or a path with shell metacharacters). Before any
 * frame is copied or handed to ffmpeg, each path is resolved and required to
 * live inside the app-owned decode temp root. Everything else about the frame
 * entry (width/height/name) is re-derived or replaced with safe defaults, so
 * no renderer-supplied string reaches an ffmpeg argument.
 */

/** Constrain width/height to sane pixel bounds (0 means "unknown"). */
const MAX_DIMENSION = 1 << 15; // 32768

function sanitizeDimension(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(Math.floor(n), MAX_DIMENSION);
}

/**
 * True when `target` is strictly inside `root` (not equal to it).
 * Uses the resolved absolute path of both sides.
 */
function isPathInside(root, target) {
  const rel = path.relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Verify a single file path is a readable file inside `rootDir`.
 * Returns the resolved path, or null when the check fails.
 */
function resolveIfStaged(candidate, rootDir) {
  if (typeof candidate !== 'string' || candidate.length === 0 || candidate.length > 4096) {
    return null;
  }
  // NUL bytes can truncate C-style path handling deeper in the stack.
  if (candidate.includes('\0')) return null;

  let resolved;
  try {
    resolved = path.resolve(candidate);
  } catch (err) {
    return null;
  }

  let rootResolved;
  try {
    rootResolved = path.resolve(rootDir);
  } catch (err) {
    return null;
  }

  if (!isPathInside(rootResolved, resolved)) return null;

  try {
    const stat = fs.statSync(resolved); // follow symlinks: a link escaping root is rejected by realpath below
    if (!stat.isFile()) return null;
  } catch (err) {
    return null;
  }

  // Symlink escape check: realpath both sides and re-verify containment.
  try {
    const real = fs.realpathSync(resolved);
    const realRoot = fs.realpathSync(rootResolved);
    if (!isPathInside(realRoot, real)) return null;
    return real;
  } catch (err) {
    return null;
  }
}

/**
 * Validate and normalize a renderer-supplied frame list.
 *
 * @param {*} frames - raw value from the renderer (expected: array of frames)
 * @param {string} rootDir - app-owned directory all frame PNGs must live in
 * @returns {Array<{index:number,name:string,pngPath:string,width:number,height:number}>}
 * @throws {Error} when the value is not a usable frame list
 */
function validateFrameList(frames, rootDir) {
  if (!Array.isArray(frames)) {
    throw new Error('Invalid frame list: expected an array.');
  }
  if (frames.length === 0) {
    throw new Error('No frames to export.');
  }
  if (frames.length > 100000) {
    throw new Error('Frame list too large.');
  }

  const validated = [];
  for (let i = 0; i < frames.length; i++) {
    const entry = frames[i];
    const pngPath = entry && typeof entry === 'object' ? entry.pngPath : undefined;
    const resolved = resolveIfStaged(pngPath, rootDir);
    if (!resolved) {
      throw new Error(
        'Frame ' + i + ' failed validation: not a staged file in the decode temp directory.'
      );
    }
    validated.push({
      index: i,
      // The original file name is display-only; it never reaches ffmpeg.
      name: 'frame' + String(i + 1).padStart(4, '0') + '.png',
      pngPath: resolved,
      width: sanitizeDimension(entry && entry.width),
      height: sanitizeDimension(entry && entry.height)
    });
  }

  return validated;
}

module.exports = { validateFrameList, isPathInside, resolveIfStaged, sanitizeDimension };
