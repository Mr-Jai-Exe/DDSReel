# DDSReel

<p align="center">
  <img src="build/icon.png" alt="DDSReel icon" width="128" />
</p>

A cross-platform desktop application for loading, previewing, sequencing, and exporting DirectDraw Surface (`.dds`) image sequences into MP4 video and animated GIF files.

DDSReel turns texture-frame sequences from game/graphics assets into playable, shareable video without converting each frame by hand.

## Features

- **Load** a folder of `.dds` files — frames are decoded via ffmpeg and staged as temporary PNGs
- **Preview** any frame on a fit-to-window canvas with letterboxing; the active frame is highlighted
- **Reorder** frames by drag-and-drop on the frame strip (export uses the displayed order)
- **Drop a folder** onto the source panel to load it quickly
- **Set FPS** (1–120) for playback/export timing
- **Rotate** the whole sequence `0° / 90° / 180° / 270°` — applied to both the canvas preview and the exported MP4/GIF
- **Export** to MP4 (H.264, `yuv420p`, even-dimension safe) or animated GIF (two-pass `palettegen`/`paletteuse`)
- **Dark theme** UI with busy states during load/export and automatic temp-file cleanup
- **Resilient loading** — corrupt/unreadable frames are skipped with a log entry instead of blocking the whole sequence

## Requirements

- **Node.js** v22+ and npm
- **[ffmpeg](https://ffmpeg.org/download.html)** available on your `PATH` (used for DDS decoding and MP4/GIF encoding)
- A folder of `.dds` image sequence frames

## Quick start

```bash
# Install dependencies
npm install

# Start the app (development)
npm start
```

1. Enter a folder path (or drag a folder onto the drop zone) and click **Load Folder**.
2. Click frames in the strip to preview them on the canvas.
3. Drag frames to reorder; export uses the displayed order.
4. Adjust FPS and rotation as needed.
5. Click **Export MP4** or **Export GIF** and choose where to save.

## Build a Windows installer

```bash
npm run dist
```

This uses `electron-builder` to produce a Windows NSIS installer:

- Output: `dist/DDSReelSetup-0.1.0.exe`
- App icon: `build/icon.png` (configured in `package.json`)

> Note: macOS (`dmg`) and Linux (`AppImage`) targets are configured in `package.json`, but building them should be done on their respective platforms/environments.

## Testing

Run the end-to-end smoke test (requires ffmpeg and a folder containing `.dds` files):

```bash
npm test -- /path/to/your/dds/folder
```

The smoke test covers folder loading, renderer/IPC integration (reorder, rotate, export args), MP4/GIF export, rotation handling, and temp-directory cleanup.

## Supported DDS formats

DDSReel relies on ffmpeg's built-in DDS decoder, so formats ffmpeg can decode are supported, including common uncompressed RGB/RGBA and compressed formats such as DXT1/3/5 (BC1/2/3), BC4/5, BC6H, and BC7.

Notes:
- Each `.dds` file contributes **one** timeline frame.
- Multi-surface data beyond the first decoded surface is not split into separate frames.
- Frames are staged as 8-bit SDR PNGs for preview/export.
- If a frame cannot be decoded, it is skipped and reported in the load log.

## Project structure

```text
DDSReel/
├── build/                 # App icon/assets used by packaging
├── main/                  # Main-process helpers
│   ├── decode.js          # DDS discovery + ffmpeg decode to temp PNGs
│   └── encode.js          # MP4/GIF export + rotation/padding + cleanup
├── renderer/              # Vanilla JS UI
│   ├── index.html
│   ├── index.js
│   └── style.css
├── tests/
│   └── e2e-smoke.js       # End-to-end smoke/integration checks
├── main.js                # Electron main process + IPC handlers
├── preload.js             # Safe renderer bridge (contextBridge)
└── package.json
```

## Architecture

- **Electron** — main process handles file I/O and ffmpeg subprocesses; renderer handles UI state and preview.
- **Decode** (`main/decode.js`) — lists `.dds` files (natural sort), decodes frames to temp PNGs, skips corrupt frames.
- **Encode** (`main/encode.js`) — exports staged PNG sequences to MP4 (`libx264`) or GIF (palette pipeline), applies `transpose` rotation, pads odd dimensions for H.264 compatibility, and cleans temp dirs.
- **Renderer** (`renderer/index.js`) — drag-drop reorder, rotation state, fit-to-window canvas preview, export wiring, busy states.
- **IPC** (`preload.js` / `main.js`) — `dds:loadFolder`, `dds:exportMp4`, `dds:exportGif`.

No native C++ addons, no bundler/framework, and no separate build step for app code — just Electron + vanilla JS + ffmpeg.

## License

MIT
