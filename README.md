# DDSReel

<p align="center">
  <img src="build/icon.png" alt="DDSReel icon" width="128" />
</p>

A cross-platform desktop application for loading, previewing, sequencing, and exporting DirectDraw Surface (`.dds`) image sequences into MP4 video and animated GIF files.

DDSReel turns texture-frame sequences from game/graphics assets into playable, shareable video without converting each frame by hand.

## Features

### New UI Layout
The application now uses a **three-zone desktop-app layout**:

- **Sidebar (left)**: Source folder panel, playback controls (FPS, rotate, zoom, background mode), and export section
- **Stage (center)**: Canvas preview, transport bar with play/pause, timeline scrubber, and frame strip with drag-reorder
- **Statusbar (bottom)**: Loading status, toast notifications, and keyboard shortcuts

### Enhanced Features

- **Frame playback** — Press **Space** to play/pause the sequence at the selected FPS, or use the ▶ button
- **Frame stepping** — ←/→ keys or buttons move one frame at a time
- **Timeline scrubber** — Drag the range input to jump to any frame
- **Zoom levels** — Fit / 100% / 200% / 400% preview; keyboard shortcuts: `Home` (first frame), `End` (last frame)
- **Background modes** — Letterbox (default), Checkerboard, Dark
- **Remove frames** — Select a frame and press **Delete** to remove it from the sequence
- **Toast notifications** — Non-blocking, auto-dismissing messages replace `alert()`

### File handling
- **Drag & drop** a folder of `.dds` files onto the drop zone or source panel
- **Browse…** button opens the native folder picker (no typing paths by hand)
- **Ctrl+L** — Open the folder picker
- **Ctrl+O** — Load a folder
- **Ctrl+E** — Export MP4
- **Ctrl+G** — Export GIF

### Export
- **MP4** (H.264, `yuv420p`, even-dimension safe) or **animated GIF** (two-pass `palettegen`/`paletteuse`)
- Rotation (0° / 90° / 180° / 270°) applied to both preview and export
- Export uses the **displayed frame order** (reorder via drag-and-drop)

### Keyboard shortcuts (global)
| Shortcut | Action |
|----------|--------|
| `Space` | Play / Pause |
| `←` / `→` | Previous / Next frame |
| `Home` | First frame |
| `End` | Last frame |
| `Delete` | Remove selected frame |
| `Ctrl+O` | Load folder |
| `Ctrl+L` | Open folder picker (Browse…) |
| `Ctrl+E` | Export MP4 |
| `Ctrl+G` | Export GIF |
| `Enter` (in FPS field) | Apply FPS |

### Security hardening (see SECURITY.md)
- Content-Security-Policy in `index.html`
- All renderer image sources validated against the app's temp directory
- IPC sender trust verification
- Frame-path escaping containment
- Busy-state guards
- Export input clamping

## Quick start

```bash
# Install dependencies
npm install

# Start the app (development)
npm start
```

## Build a Windows installer

```bash
npm run dist
```

This uses `electron-builder` to produce a Windows NSIS installer:

- Output: `dist/DDSReelSetup-0.1.0.exe`
- App icon: `build/icon.png` (configured in `package.json`)

> Note: Building macOS (`dmg`) and Linux (`AppImage`) targets should be done on their respective platforms/environments.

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

## License

MIT
