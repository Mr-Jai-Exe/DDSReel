use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use tempfile::TempDir;
use tracing::{debug, warn};
use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Errors that can occur during encoding
#[derive(Error, Debug, Serialize)]
#[serde(tag = "type", content = "message")]
pub enum EncodeError {
    #[error("No frames to export")]
    NoFrames,
    #[error("Frame list too large (max 100000)")]
    TooManyFrames,
    #[error("Invalid frame path: {0}")]
    InvalidFramePath(String),
    #[error("Frame file not found: {0}")]
    FrameNotFound(String),
    #[error("Invalid output path: {0}")]
    InvalidOutputPath(String),
    #[error("FFmpeg initialization failed: {0}")]
    FfmpegInit(String),
    #[error("Encoding failed: {0}")]
    EncodingFailed(String),
    #[error("Failed to create temp directory: {0}")]
    TempDirFailed(String),
    #[error("Dimension error: {0}")]
    DimensionError(String),
}

impl From<EncodeError> for String {
    fn from(err: EncodeError) -> Self {
        err.to_string()
    }
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct ExportParams {
    pub frames: Vec<String>,
    pub output: String,
    pub fps: i32,
    pub rotation: i32,
    pub format: ExportFormat,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum ExportFormat {
    Mp4,
    Gif,
}

#[derive(Serialize, Deserialize, Debug)]
pub struct ExportResult {
    pub ok: bool,
    pub output: Option<String>,
    pub error: Option<String>,
}

const ALLOWED_ROTATIONS: &[i32] = &[0, 90, 180, 270];
const FPS_MIN: i32 = 1;
const FPS_MAX: i32 = 120;
const MAX_FRAMES: usize = 100_000;

/// Sanitize rotation to allowed values
fn sanitize_rotation(rotation: i32) -> i32 {
    if ALLOWED_ROTATIONS.contains(&rotation) {
        rotation
    } else {
        0
    }
}

/// Clamp FPS to valid range
fn clamp_fps(fps: i32) -> i32 {
    fps.clamp(FPS_MIN, FPS_MAX)
}

/// Sanitize output path - must be absolute and not contain shell metacharacters
fn sanitize_output_path(out_path: &str) -> Result<PathBuf, EncodeError> {
    if out_path.is_empty() || out_path.len() > 4096 {
        return Err(EncodeError::InvalidOutputPath("Path length invalid".to_string()));
    }
    if out_path.contains('\0') {
        return Err(EncodeError::InvalidOutputPath("Path contains null byte".to_string()));
    }
    let path = PathBuf::from(out_path);
    if !path.is_absolute() {
        return Err(EncodeError::InvalidOutputPath("Path must be absolute".to_string()));
    }
    // Check for shell metacharacters
    let forbidden = ['&', '|', ';', '$', '`', '>', '<', '"', '\'', '\n', '\r'];
    if out_path.chars().any(|c| forbidden.contains(&c)) {
        return Err(EncodeError::InvalidOutputPath("Path contains forbidden characters".to_string()));
    }
    Ok(path)
}

/// Compute even dimensions for H.264 (yuv420p requires even dimensions)
fn compute_even_dims(width: u32, height: u32, rotation: i32) -> (u32, u32) {
    let (mut w, mut h) = if rotation == 90 || rotation == 270 {
        (height, width)
    } else {
        (width, height)
    };
    if w % 2 != 0 { w += 1; }
    if h % 2 != 0 { h += 1; }
    w = w.max(2);
    h = h.max(2);
    (w, h)
}

/// Build ffmpeg transpose filter string
fn build_transpose_filter(rotation: i32) -> Option<String> {
    match rotation {
        90 => Some("transpose=1".to_string()),
        180 => Some("transpose=1,transpose=1".to_string()),
        270 => Some("transpose=2".to_string()),
        _ => None,
    }
}

/// Find ffmpeg executable
fn find_ffmpeg() -> Result<PathBuf, EncodeError> {
    // Try common locations
    let candidates = [
        "ffmpeg",
        "ffmpeg.exe",
        "C:\\ffmpeg\\bin\\ffmpeg.exe",
        "C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe",
        "C:\\Program Files (x86)\\ffmpeg\\bin\\ffmpeg.exe",
    ];

    for candidate in &candidates {
        if Command::new(candidate).arg("-version").stdout(Stdio::null()).stderr(Stdio::null()).status().is_ok() {
            return Ok(PathBuf::from(candidate));
        }
    }

    Err(EncodeError::FfmpegInit("ffmpeg not found in PATH or common locations. Please install ffmpeg.".to_string()))
}

/// Validate frame paths exist and are readable
fn validate_frames(frames: &[String]) -> Result<(), EncodeError> {
    if frames.is_empty() {
        return Err(EncodeError::NoFrames);
    }
    if frames.len() > MAX_FRAMES {
        return Err(EncodeError::TooManyFrames);
    }
    for frame in frames {
        let path = Path::new(frame);
        if !path.exists() {
            return Err(EncodeError::FrameNotFound(frame.clone()));
        }
        if !path.is_file() {
            return Err(EncodeError::InvalidFramePath(frame.clone()));
        }
    }
    Ok(())
}

/// Export frames to MP4 (H.264)
pub async fn export_mp4(params: ExportParams) -> ExportResult {
    let rotation = sanitize_rotation(params.rotation);
    let fps = clamp_fps(params.fps);
    let output_path = match sanitize_output_path(&params.output) {
        Ok(p) => p,
        Err(e) => return ExportResult { ok: false, output: None, error: Some(e.to_string()) },
    };

    if let Err(e) = validate_frames(&params.frames) {
        return ExportResult { ok: false, output: None, error: Some(e.to_string()) };
    }

    let ffmpeg = match find_ffmpeg() {
        Ok(p) => p,
        Err(e) => return ExportResult { ok: false, output: None, error: Some(e.to_string()) },
    };

    // Create temp directory for frame copies with sequential names
    let temp_dir = match TempDir::new() {
        Ok(d) => d,
        Err(e) => return ExportResult { ok: false, output: None, error: Some(format!("Failed to create temp dir: {}", e)) },
    };

    // Copy frames to temp dir with sequential naming (frame_%04d.png)
    for (i, frame) in params.frames.iter().enumerate() {
        let dst = temp_dir.path().join(format!("{:04}.png", i + 1));
        if let Err(e) = std::fs::copy(frame, &dst) {
            warn!("Failed to copy frame {}: {}", i, e);
            return ExportResult { ok: false, output: None, error: Some(format!("Failed to copy frame: {}", e)) };
        }
    }

    // Determine dimensions from first frame (using ffprobe or assume)
    // We'll use a simple approach: probe first frame
    let first_frame = &params.frames[0];
    let (width, height) = match probe_dimensions(&ffmpeg, first_frame) {
        Ok(d) => d,
        Err(e) => {
            warn!("Failed to probe dimensions: {}", e);
            return ExportResult { ok: false, output: None, error: Some(format!("Failed to probe dimensions: {}", e)) };
        }
    };

    let (even_width, even_height) = compute_even_dims(width, height, rotation);
    let scale_filter = format!("scale={}:{}", even_width, even_height);

    let transpose_filter = build_transpose_filter(rotation);

    let filter_complex = match transpose_filter {
        Some(tf) => format!("{},{}", tf, scale_filter),
        None => scale_filter,
    };

    let input_pattern = temp_dir.path().join("%04d.png").to_string_lossy().to_string();

    let args = vec![
        "-y".to_string(),
        "-framerate".to_string(),
        fps.to_string(),
        "-i".to_string(),
        input_pattern,
        "-vf".to_string(),
        filter_complex,
        "-c:v".to_string(),
        "libx264".to_string(),
        "-preset".to_string(),
        "medium".to_string(),
        "-crf".to_string(),
        "18".to_string(),
        "-pix_fmt".to_string(),
        "yuv420p".to_string(),
        "-movflags".to_string(),
        "+faststart".to_string(),
        output_path.to_string_lossy().to_string(),
    ];

    debug!("Running ffmpeg: {:?}", args);

    let output = Command::new(&ffmpeg)
        .args(&args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output();

    match output {
        Ok(output) => {
            if output.status.success() {
                ExportResult {
                    ok: true,
                    output: Some(output_path.to_string_lossy().to_string()),
                    error: None,
                }
            } else {
                let stderr = String::from_utf8_lossy(&output.stderr);
                warn!("MP4 export failed: {}", stderr);
                ExportResult {
                    ok: false,
                    output: None,
                    error: Some(format!("MP4 export failed: {}", stderr)),
                }
            }
        }
        Err(e) => {
            warn!("Failed to execute ffmpeg: {}", e);
            ExportResult {
                ok: false,
                output: None,
                error: Some(format!("Failed to execute ffmpeg: {}", e)),
            }
        }
    }
}

/// Export frames to GIF
pub async fn export_gif(params: ExportParams) -> ExportResult {
    let rotation = sanitize_rotation(params.rotation);
    let fps = clamp_fps(params.fps);
    let output_path = match sanitize_output_path(&params.output) {
        Ok(p) => p,
        Err(e) => return ExportResult { ok: false, output: None, error: Some(e.to_string()) },
    };

    if let Err(e) = validate_frames(&params.frames) {
        return ExportResult { ok: false, output: None, error: Some(e.to_string()) };
    }

    let ffmpeg = match find_ffmpeg() {
        Ok(p) => p,
        Err(e) => return ExportResult { ok: false, output: None, error: Some(e.to_string()) },
    };

    // Create temp directory for frame copies
    let temp_dir = match TempDir::new() {
        Ok(d) => d,
        Err(e) => return ExportResult { ok: false, output: None, error: Some(format!("Failed to create temp dir: {}", e)) },
    };

    // Copy frames to temp dir
    for (i, frame) in params.frames.iter().enumerate() {
        let dst = temp_dir.path().join(format!("{:04}.png", i + 1));
        if let Err(e) = std::fs::copy(frame, &dst) {
            warn!("Failed to copy frame {}: {}", i, e);
            return ExportResult { ok: false, output: None, error: Some(format!("Failed to copy frame: {}", e)) };
        }
    }

    let first_frame = &params.frames[0];
    let (width, height) = match probe_dimensions(&ffmpeg, first_frame) {
        Ok(d) => d,
        Err(e) => {
            warn!("Failed to probe dimensions: {}", e);
            return ExportResult { ok: false, output: None, error: Some(format!("Failed to probe dimensions: {}", e)) };
        }
    };

    let (even_width, even_height) = compute_even_dims(width, height, rotation);
    let scale_filter = format!("scale={}:{}", even_width, even_height);

    let transpose_filter = build_transpose_filter(rotation);

    let filter_complex = match transpose_filter {
        Some(tf) => format!("{},{}", tf, scale_filter),
        None => scale_filter,
    };

    let input_pattern = temp_dir.path().join("%04d.png").to_string_lossy().to_string();

    // Two-pass GIF: first generate palette, then encode
    let palette_path = temp_dir.path().join("palette.png");

    // Pass 1: Generate palette
    let args_palette = vec![
        "-y".to_string(),
        "-framerate".to_string(),
        fps.to_string(),
        "-i".to_string(),
        input_pattern.clone(),
        "-vf".to_string(),
        format!("{},palettegen=stats_mode=full", filter_complex),
        palette_path.to_string_lossy().to_string(),
    ];

    debug!("Running ffmpeg (palette): {:?}", args_palette);

    let output = Command::new(&ffmpeg)
        .args(&args_palette)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output();

    let output = match output {
        Ok(o) => o,
        Err(e) => {
            warn!("Failed to execute ffmpeg (palette): {}", e);
            return ExportResult { ok: false, output: None, error: Some(format!("Failed to execute ffmpeg: {}", e)) };
        }
    };
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        warn!("GIF palette generation failed: {}", stderr);
        return ExportResult { ok: false, output: None, error: Some(format!("Palette generation failed: {}", stderr)) };
    }

    // Pass 2: Encode GIF using palette
    let args_gif = vec![
        "-y".to_string(),
        "-framerate".to_string(),
        fps.to_string(),
        "-i".to_string(),
        input_pattern,
        "-i".to_string(),
        palette_path.to_string_lossy().to_string(),
        "-lavfi".to_string(),
        format!("{} [x]; [x][1:v] paletteuse=dither=bayer:bayer_scale=5", filter_complex),
        "-loop".to_string(),
        "0".to_string(),
        output_path.to_string_lossy().to_string(),
    ];

    debug!("Running ffmpeg (gif): {:?}", args_gif);

    let output = Command::new(&ffmpeg)
        .args(&args_gif)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output();

    match output {
        Ok(output) => {
            if output.status.success() {
                ExportResult {
                    ok: true,
                    output: Some(output_path.to_string_lossy().to_string()),
                    error: None,
                }
            } else {
                let stderr = String::from_utf8_lossy(&output.stderr);
                warn!("GIF export failed: {}", stderr);
                ExportResult {
                    ok: false,
                    output: None,
                    error: Some(format!("GIF export failed: {}", stderr)),
                }
            }
        }
        Err(e) => {
            warn!("Failed to execute ffmpeg: {}", e);
            ExportResult {
                ok: false,
                output: None,
                error: Some(format!("Failed to execute ffmpeg: {}", e)),
            }
        }
    }
}

/// Probe video dimensions using ffprobe
fn probe_dimensions(ffmpeg: &Path, frame_path: &str) -> Result<(u32, u32), String> {
    // Use ffprobe to get dimensions
    let ffprobe = ffmpeg.with_file_name("ffprobe");
    let ffprobe = if ffprobe.exists() { ffprobe } else { PathBuf::from("ffprobe") };

    let output = Command::new(&ffprobe)
        .args([
            "-v", "error",
            "-select_streams", "v:0",
            "-show_entries", "stream=width,height",
            "-of", "csv=s=x:p=0",
            frame_path
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output();

    match output {
        Ok(output) => {
            if output.status.success() {
                let stdout = String::from_utf8_lossy(&output.stdout);
                let parts: Vec<&str> = stdout.trim().split('x').collect();
                if parts.len() == 2 {
                    let width = parts[0].parse().map_err(|_| "Invalid width")?;
                    let height = parts[1].parse().map_err(|_| "Invalid height")?;
                    Ok((width, height))
                } else {
                    Err("Unexpected ffprobe output format".to_string())
                }
            } else {
                let stderr = String::from_utf8_lossy(&output.stderr);
                Err(format!("ffprobe failed: {}", stderr))
            }
        }
        Err(e) => Err(format!("Failed to execute ffprobe: {}", e)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn test_sanitize_rotation() {
        assert_eq!(sanitize_rotation(0), 0);
        assert_eq!(sanitize_rotation(90), 90);
        assert_eq!(sanitize_rotation(180), 180);
        assert_eq!(sanitize_rotation(270), 270);
        assert_eq!(sanitize_rotation(360), 0);
        assert_eq!(sanitize_rotation(-5), 0);
        assert_eq!(sanitize_rotation(45), 0);
    }

    #[test]
    fn test_clamp_fps() {
        assert_eq!(clamp_fps(0), 1);
        assert_eq!(clamp_fps(-10), 1);
        assert_eq!(clamp_fps(24), 24);
        assert_eq!(clamp_fps(300), 120);
        assert_eq!(clamp_fps(60), 60);
    }

    #[test]
    fn test_sanitize_output_path() {
        let valid = PathBuf::from("C:\\Users\\test\\output.mp4");
        assert!(sanitize_output_path(valid.to_str().unwrap()).is_ok());

        assert!(sanitize_output_path("relative.mp4").is_err());
        assert!(sanitize_output_path("").is_err());
        assert!(sanitize_output_path("C:\\path\"with\"quotes.mp4").is_err());
        assert!(sanitize_output_path("C:\\path|pipe.mp4").is_err());
    }

    #[test]
    fn test_compute_even_dims() {
        assert_eq!(compute_even_dims(1920, 1080, 0), (1920, 1080));
        assert_eq!(compute_even_dims(1921, 1080, 0), (1922, 1080));
        assert_eq!(compute_even_dims(1920, 1081, 0), (1920, 1082));
        // Rotation 90/270 swaps dimensions
        assert_eq!(compute_even_dims(1920, 1080, 90), (1080, 1920));
        assert_eq!(compute_even_dims(1920, 1080, 270), (1080, 1920));
    }

    #[test]
    fn test_build_transpose_filter() {
        assert_eq!(build_transpose_filter(0), None);
        assert_eq!(build_transpose_filter(90), Some("transpose=1".to_string()));
        assert_eq!(build_transpose_filter(180), Some("transpose=1,transpose=1".to_string()));
        assert_eq!(build_transpose_filter(270), Some("transpose=2".to_string()));
        assert_eq!(build_transpose_filter(45), None);
    }
}