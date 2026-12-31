# DDSReel

<p align="center">
  <img src="build/icon.png" alt="DDSReel icon" width="128" />
</p>

A cross-platform desktop application for loading, previewing, sequencing, and exporting DirectDraw Surface (`.dds`) image sequences into MP4 video and animated GIF files.

DDSReel turns texture-frame sequences from game/graphics assets into playable, shareable video without converting each frame by hand.

## Implementations

This repository contains two implementations:

| Version | Location | Runtime | Binary Size | Startup | Status |
|---------|----------|---------|-------------|---------|--------|
| **Electron (original)** | `/` (root) | Electron + Node.js | ~100 MB | ~3-5 s | Stable |
| **Rust/Tauri (new)** | `/rust` | Tauri 2 + Rust | **~7 MB** | **<1 s** | **Recommended** |

The Rust/Tauri port was created to achieve dramatically smaller install size and faster startup while maintaining feature parity.

---

## Rust/Tauri Version (Recommended)

### Features
All Electron features preserved:
- Folder loading, native folder picker, drag & drop
- Frame preview with zoom (fit / 100% / 200% / 400%), background modes (letterbox, checkerboard, dark)
- Playback controls: Space (play/pause), ←/→ (step), timeline scrubber, Home/End
- Drag-reorder frames, Delete to remove frames
- MP4 (H.264, yuv420p) and GIF (two-pass palettegen/paletteuse) export with rotation
- Keyboard shortcuts: Ctrl+O (load), Ctrl+L (browse), Ctrl+E (MP4), Ctrl+G (GIF)

### Security hardening (see `rust/SECURITY.md`)
- Content-Security-Policy with asset protocol for safe local image loading
- All renderer image sources validated via Tauri's `convertFileSrc()` (asset: URLs only)
- Frame-path escaping containment: only absolute paths from the app's decode temp directory
- Busy-state guards on load/export buttons
- Export input clamping (FPS 1-120, rotation 0/90/180/270)
- Capability-based permissions (dialog, fs, shell, process)

### Quick start (Rust/Tauri)

```bash
cd rust

# Install Rust if needed: https://rustup.rs

# Development (hot reload)
cargo tauri dev

# Release build (produces app.exe, MSI, NSIS installer)
cargo tauri build
```

**Build outputs** (in `target/release/bundle/`):
- `app.exe` — standalone executable (~7 MB)
- `DDSReel_0.1.0_x64_en-US.msi` — Windows Installer (~3.3 MB)
- `DDSReel_0.1.0_x64-setup.exe` — NSIS installer (~2.3 MB)

### Requirements
- **Rust** 1.75+ (edition 2024)
- **Node.js** 18+ (for Vite frontend build)
- **FFmpeg** in PATH (for MP4/GIF export)
- Windows 10+ (tested)

### Architecture
```
rust/
├── Cargo.toml              # Workspace root
├── src-tauri/              # Tauri application
│   ├── Cargo.toml
│   ├── tauri.conf.json
│   ├── capabilities/       # Permission manifests
│   ├── icons/              # App icons
│   └── src/
│       ├── main.rs         # Entry point
│       └── lib.rs          # Tauri commands (dds_load_folder, export_mp4_cmd, ...)
├── src/                    # Frontend (Vite + vanilla JS)
│   ├── index.html
│   ├── style.css
│   └── main.js             # Tauri invoke API, native drag-drop, asset: URLs
├── dda/                    # DDS decoding crate (ddsfile + image_dds)
├── encode/                 # FFmpeg wrapper for MP4/GIF export
└── validate/               # Path validation & sanitization
```

### How it works
1. **Load folder** → `dds_load_folder` command decodes all `.dds` frames to PNG in `AppData\DDSReel\decode-<uuid>\`
2. **Preview** → Frontend receives frame `path` strings, converts to `asset:` URLs via `convertFileSrc()` (served by Tauri's asset protocol)
3. **Export** → `export_mp4_cmd` / `export_gif_cmd` show native save dialog, invoke FFmpeg subprocess with ordered frame paths

---

## Electron Version (Legacy)

### Features
Same feature set as the Rust version, implemented in Electron.

### Quick start

```bash
# Install dependencies
npm install

# Start the app (development)
npm start
```

### Build a Windows installer

```bash
npm run dist
```

Output: `dist/DDSReelSetup-0.1.0.exe` (uses `electron-builder`)

### Testing
```bash
npm test -- /path/to/your/dds/folder
```

Smoke test covers folder loading, renderer/IPC integration (reorder, rotate, export args), MP4/GIF export, rotation handling, and temp-directory cleanup.

---

## Supported DDS Formats

Both versions rely on the underlying decoder:
- **Electron**: ffmpeg's built-in DDS decoder
- **Rust**: `ddsfile` + `image_dds` crates

Supported: common uncompressed RGB/RGBA and compressed formats — DXT1/3/5 (BC1/2/3), BC4/5, BC6H, BC7.

Notes:
- Each `.dds` file = one timeline frame
- Multi-surface data beyond the first decoded surface is not split
- Frames staged as 8-bit SDR PNGs for preview/export
- Undecodable frames are skipped and reported

---

## License

MIT