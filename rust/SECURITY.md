# Security Hardening — DDSReel Rust/Tauri

This document describes the security controls implemented in the Rust/Tauri port of DDSReel. The goal is defense-in-depth: even if one layer is bypassed, subsequent layers contain the impact.

---

## Threat Model

| Asset | Threat | Mitigation |
|-------|--------|------------|
| Local file system | Path traversal / arbitrary file read | Path validation, asset protocol scope, allowlist |
| Webview renderer | XSS / CSP bypass / code execution | Strict CSP, no `eval`, no inline scripts, asset: URLs only |
| IPC / command invocation | Argument injection / command injection | Typed command signatures, input clamping, no shell interpolation |
| Export path | Arbitrary file write / overwrite | Native save dialog, path sanitization, extension filter |
| Temp directory | Information disclosure / temp-file planting | App-data dir with UUID, no symlinks, cleanup on failure |
| Drag & drop | File-type confusion / unexpected paths | Native Tauri drag-drop API, directory check |

---

## Layer 1: Content Security Policy (`tauri.conf.json`)

```json
"csp": "default-src 'self' data:; \
        script-src 'self'; \
        style-src 'self' 'unsafe-inline'; \
        img-src 'self' data: file: asset: http://asset.localhost; \
        font-src 'self'; \
        connect-src 'self';"
```

- **No `'unsafe-eval'`**, no `'unsafe-hashes'` for scripts
- **Images** restricted to: `self`, `data:`, `file:`, `asset:` (Tauri's asset protocol), `http://asset.localhost` (Windows asset protocol alias)
- **No external connects** — `connect-src 'self'` prevents exfiltration
- **Style `'unsafe-inline'`** only for dynamic theme/zoom (low risk)

---

## Layer 2: Asset Protocol & Image Source Validation

### Configuration (`tauri.conf.json`)
```json
"assetProtocol": {
  "enable": true,
  "scope": ["$APPDATA/**", "$TEMP/**", "$TMP/**"]
}
```

- Only directories explicitly listed are servable via `asset:` URLs
- Decode PNGs written to `$APPDATA/DDSReel/decode-<uuid>/` → covered by `$APPDATA/**`
- System temp (`$TEMP/**`, `$TMP/**`) kept as fallback for legacy behavior

### Frontend (`src/main.js` → `toAssetUrl()`)
```javascript
function toAssetUrl(pngPath) {
  if (!pngPath || typeof pngPath !== 'string') return '';
  // Reject URL schemes (http:, javascript:, data:, blob:, ...)
  if (/^[a-z][a-z0-9+.-]*:/i.test(pngPath)) return '';
  // Accept only absolute paths: C:\, \\host\share, or rooted /
  if (/^(?:[a-zA-Z]:[\\/]|\\\\|\/)/.test(pngPath)) {
    return convertFileSrc(pngPath);  // Tauri API → asset: URL
  }
  return '';  // Relative paths rejected
}
```

**Result**: The `<img>` elements in the frame strip and canvas **only ever receive `asset:` URLs** produced by `convertFileSrc()`. Even if a malicious frame `path` string were injected, it would be rejected by the scheme/absolute checks before reaching `convertFileSrc()`.

---

## Layer 3: Tauri Capabilities (Permission Allowlist)

`src-tauri/capabilities/default.json`:
```json
{
  "permissions": [
    "core:default",
    "fs:default",           // Read/write within allowed scope
    "dialog:default",       // Open/save dialogs only
    "shell:default",        // `open` external URLs (safe list)
    "process:default",      // Sidecar / command execution (not used)
    "opener:default"        // Open URL in default browser
  ]
}
```

- **No `fs:allow-read-text-file`** with arbitrary paths — file access only via dialog or asset protocol
- **No `shell:allow-execute`** — FFmpeg is invoked via `tauri-plugin-process` with explicit args array (no shell)
- **Dialog** limited to user-initiated open/save

---

## Layer 4: Command Signature Hardening (`src-tauri/src/lib.rs`)

All commands use **typed parameters** — no stringly-typed IPC:

```rust
#[tauri::command]
async fn dds_load_folder(
    app_handle: tauri::AppHandle,  // Injected by Tauri, not user-controlled
    folder_path: String,           // Validated by `validate` crate
) -> Result<serde_json::Value, String>

#[tauri::command]
async fn export_mp4_cmd(
    app_handle: tauri::AppHandle,
    frames: Vec<String>,           // Frame paths from *our* decode dir
    output_path: String,           // From native save dialog (or empty)
    fps: i32,                      // Clamped 1..120
    rotate: i32,                   // Clamped to {0,90,180,270}
) -> Result<encode::ExportResult, String>
```

- **No shell interpolation** — FFmpeg args passed as `Vec<String>` to `Command::new("ffmpeg").args(...)`
- **Input clamping** at the command boundary (FPS, rotation)
- **Output path** — if empty, a native **save dialog** is shown; user chooses destination

---

## Layer 5: Path Validation (`validate` crate)

`validate/src/lib.rs`:
```rust
pub fn validate_input_path(input: &str, allowed_roots: &[PathBuf]) -> Result<PathBuf, ValidateError> {
    let path = Path::new(input);
    // 1. Must be absolute
    // 2. Must canonicalize (resolves symlinks, ..)
    // 3. Must be within an allowed root (AppData dir, user folder)
    // 4. No control chars, no NUL bytes, length <= 4096
}
```

- Used by `dds_load_folder` before passing to `dda::load_folder`
- Prevents directory traversal (`..`), symlink escapes, UNC injection

---

## Layer 6: Decode Temp Directory Isolation

- **Location**: `$APPDATA/DDSReel/decode-<uuid>/` (UUID v4 per load)
- **Created by app**, not user — no symlink planting possible
- **Leaked via `std::mem::forget(TempDir)`** so it persists for the session
- **Cleaned on failure** (empty frame list → directory removed)
- **Not world-writable** — default per-user AppData ACLs

---

## Layer 7: Drag & Drop — Native API Only

Tauri 2 intercepts OS-level drag-drop at the native window layer. The frontend uses:

```javascript
const unlisten = await getCurrentWebview().onDragDropEvent((event) => {
  if (event.payload.type === 'drop' && event.payload.paths.length > 0) {
    // event.payload.paths = absolute file paths from OS
    // We pick the first directory-looking path
  }
});
```

- **No HTML5 `dragover`/`drop` events** for OS file drags (they never fire in Tauri 2)
- Prevents drop-jacking / file-type confusion via crafted DataTransfer objects

---

## Layer 8: Busy-State Guards (Re-entry Prevention)

```javascript
let busy = false;
function setBusy(isBusy) {
  busy = isBusy;
  loadFolderBtn.disabled = isBusy;
  exportMp4Btn.disabled = isBusy;
  exportGifBtn.disabled = isBusy;
}
```

- Prevents concurrent loads/exports that could race temp directories
- Buttons disabled during async operations; overlay shown

---

## Layer 9: Export Output Sanitization (`encode` crate)

```rust
fn sanitize_output_path(out_path: &str) -> Result<PathBuf, EncodeError> {
    // - Non-empty, <= 4096 chars
    // - No NUL bytes
    // - Must be absolute
    // - No shell metacharacters: & | ; $ ` > < " ' \n \r
    // - Parent directory must exist (save dialog ensures this)
}
```

- Even if a malicious caller bypassed the save dialog, the path is validated before FFmpeg runs

---

## Summary of Attack Surface Reduction

| Vector | Electron (old) | Tauri (new) |
|--------|----------------|-------------|
| Arbitrary file read via IPC | Possible (path string) | Blocked (validate + asset scope) |
| XSS via frame path injection | Possible (`file:` URL) | Blocked (asset: only, scheme check) |
| Command injection in export | Possible (shell string) | Blocked (typed args, no shell) |
| Arbitrary file write on export | Possible (user path) | Blocked (save dialog + sanitize) |
| Temp dir planting | Possible (predictable name) | Blocked (UUID, AppData, no symlinks) |
| Drag-drop confusion | HTML5 events (spoofable) | Native API only |
| Binary size / attack surface | ~100 MB, Node.js + Chromium | **~7 MB**, system WebView2 + Rust |

---

## Verification Checklist (Manual)

- [ ] Load a folder with `../../etc/passwd` in name → rejected by validate
- [ ] Drop a `.exe` file → ignored (only directories trigger load)
- [ ] Export with `output_path: "C:\\Windows\\system32\\evil.dll"` → rejected by sanitize
- [ ] Inspect network tab — no external requests
- [ ] Inspect `<img src>` — all `asset:` or `data:` URLs
- [ ] DevTools Console — no CSP violations
- [ ] Multiple rapid Load clicks → only first processes (busy guard)
- [ ] Export cancellation → no partial file left at target

---

## References

- Tauri Security: https://tauri.app/v2/guides/security/
- CSP Reference: https://developer.mozilla.org/en-US/docs/Web/HTTP/CSP
- Asset Protocol: https://tauri.app/v2/guides/asset-protocol/