# DDSReel design doc

**Intent:** A cross-platform desktop app for loading DirectDraw Surface (.dds) image sequences, previewing and sequencing the frames, and exporting them to MP4 video and animated GIF.

**Why:** .dds is a game/graphics texture format with no easy built-in path to video. Users need to turn DDS frame sequences into playable/shareable MP4s and GIFs without converting each frame by hand.

## Goals
- Open a folder of .dds files and list the sequence.
- Preview any frame on a canvas.
- Reorder frames (drag/drop or up/down) and set frame rate (FPS).
- Export the sequence as MP4 (H.264) and as animated GIF.
- Cross-platform desktop app (Windows primary; Electron so macOS/Linux come along).
- Support every DDS format where ffmpeg's decoder can reach it (DXT1/3/5, BC4/5, BC6H, BC7, uncompressed RGB/RGBA, cubemaps, volume textures, mipmaps — verified empirically per format).

## Non-goals (v1)
- Editing individual frame pixels.
- Audio tracks.
- Batch-processing multiple independent sequences in one run.
- Importing non-.dds sources.

## Anti-goals
- Becoming a general video editor.
- Supporting image formats other than .dds.

## Constraints
- Electron + Node.js (main process) + vanilla JS renderer (HTML/canvas).
- ffmpeg handles both DDS decode and MP4/GIF encode — one tool, already required for export.
- Decoded frames staged as temp PNGs, then a single ffmpeg encode pass per output.
- No native C++ addons for v1 (keeps shipping simple); if a DDS format ffmpeg cannot decode is needed, that specific gap is logged and revisited in v2.

## Approaches considered
- **A. ffmpeg for decode + encode** (chosen) — smallest code, one dependency already required. Risk: ffmpeg may not decode every DDS variant (e.g., some BC7/cubemap/volume cases).
- **B. JS/WASM DDS decoder + ffmpeg encode** — more format control, but no JS library reliably covers all formats including BC7; more code.
- **C. Native Node C++ addon + ffmpeg encode** — most complete coverage, but native build/shipping complexity not justified for v1.

## How it works (decided)
1. **Main process:** user picks a folder → Node `fs` lists `.dds` files → for each frame, spawn `ffmpeg -i frame.dds -f image2pipe -` (or decode to temp PNG) to get a bitmap.
2. **Temp stage:** decoded frames written to a temp dir as sequentially named PNGs (preserving the user's sequence order).
3. **Renderer:** file list + drag-to-reorder strip, preview canvas showing current frame, FPS input, Export MP4 / Export GIF buttons opening save dialogs.
4. **Export:** renderer asks main to run ffmpeg against the temp PNG sequence:
   - MP4: `ffmpeg -framerate <fps> -i temp/%04d.png -c:v libx264 -pix_fmt yuv420p out.mp4`
   - GIF: two-pass `ffmpeg` palettegen/paletteuse with `-framerate <fps>`.

## What's left to the builder
- Exact ffmpeg DDS format coverage (which of BC7, cubemaps, volume textures decode cleanly) — verify by test, log gaps.
- Window/menu wiring, save-dialog defaults, temp-dir cleanup on exit.
- Packaging (electron-builder or plain `npm run dist`) — decided later, not blocking v1 code.