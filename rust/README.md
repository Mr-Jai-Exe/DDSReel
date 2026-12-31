# DDSReel (Rust/Tauri Port)

A lightweight, fast DDS frame sequence player and exporter built with Rust and Tauri.

## Features

- **DDS Decoding**: Native Rust DDS format support via `dds` crate
- **Frame Preview**: Real-time canvas preview with zoom, rotation, and playback controls
- **Export**: MP4 (H.264) and GIF export with configurable FPS and rotation
- **Drag & Drop**: Load folders by dragging onto the app
- **Keyboard Shortcuts**: Space (play/pause), arrows (step), Home/End (first/last), Del (remove)
- **Security Hardened**: Path validation, CSP, URL scheme rejection, busy guards

## Architecture

```
rust/
├── Cargo.toml              # Workspace root
├── cargo-dist.toml         # Installer config
├── package.json            # Frontend build config
├── vite.config.js          # Vite config
├── src/                    # Frontend (HTML/CSS/JS)
│   ├── index.html
│   ├── style.css
│   └── main.js
├── src-tauri/              # Tauri application
│   ├── Cargo.toml
│   ├── tauri.conf.json
│   ├── build.rs
│   ├── icons/              # App icons
│   └── src/
│       ├── main.rs         # Entry point
│       └── lib.rs          # Commands & setup
├── dda/                    # DDS decoding crate
│   ├── Cargo.toml
│   └── src/lib.rs
├── encode/                 # MP4/GIF encoding crate
│   ├── Cargo.toml
│   └── src/lib.rs
└── validate/               # Path validation crate
    ├── Cargo.toml
    └── src/lib.rs
```

## Prerequisites

- **Rust**: 1.82+ (`rustup update`)
- **Node.js**: 20+ (for frontend build)
- **Tauri CLI**: `cargo install tauri-cli --version ^2`

## Development

```bash
# Install frontend dependencies
cd rust
npm install

# Run in development mode
cargo tauri dev
```

## Building

```bash
# Build frontend
npm run build

# Build Tauri app (debug)
cargo tauri build

# Build release with installer
cargo tauri build --release
```

## Installer Generation

Using `cargo-dist`:

```bash
# Install cargo-dist
cargo install cargo-dist

# Build distributable artifacts
cargo dist build

# Output in target/release/
# - ddsreel-x.x.x-x86_64-pc-windows-msvc.msi (Windows installer)
# - ddsreel-x.x.x-x86_64-pc-windows-msvc.zip (portable)
```

## Keyboard Shortcuts

| Key | Action |
|-----|--------|
| Space | Play/Pause |
| ← / → | Previous/Next frame |
| Home | First frame |
| End | Last frame |
| Delete | Remove selected frame |
| Ctrl+O | Load folder |
| Ctrl+L | Browse folder |
| Ctrl+E | Export MP4 |
| Ctrl+G | Export GIF |

## Security

The application implements multiple security layers:

1. **Path Validation**: All frame paths validated against app-owned temp directory
2. **CSP**: Strict Content-Security-Policy in HTML
3. **URL Scheme Rejection**: Only `file:` URLs and absolute paths accepted
3. **Busy Guards**: Re-entry protection on load/export operations
4. **IPC Sender Trust**: Rust commands validate caller context

## Performance Targets

| Metric | Target |
|--------|--------|
| Binary size (release) | < 25 MB |
| Installer size | < 30 MB |
| Cold start time | < 1.5s |
| Memory at idle | < 50 MB |

## License

MIT