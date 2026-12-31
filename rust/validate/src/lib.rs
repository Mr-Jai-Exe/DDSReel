use std::path::{Path, PathBuf};
use std::fs;
use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Errors for validation
#[derive(Error, Debug, Serialize)]
#[serde(tag = "type", content = "message")]
pub enum ValidateError {
    #[error("Invalid frame list: expected an array")]
    NotArray,
    #[error("No frames to export")]
    NoFrames,
    #[error("Frame list too large (max 100000)")]
    TooManyFrames,
    #[error("Frame {index} failed validation: {reason}")]
    FrameValidationFailed { index: usize, reason: String },
    #[error("Invalid dimension value")]
    InvalidDimension,
}

/// Frame input from renderer (matches TypeScript interface)
#[derive(Debug, Clone, Deserialize)]
pub struct RawFrame {
    pub index: usize,
    pub name: String,
    pub png_path: String,
    pub width: Option<u32>,
    pub height: Option<u32>,
}

/// Validated frame (output after validation)
#[derive(Debug, Clone, Serialize)]
pub struct ValidatedFrame {
    pub index: usize,
    pub name: String,
    pub png_path: String,
    pub width: u32,
    pub height: u32,
}

/// Maximum allowed dimension
const MAX_DIMENSION: u32 = 32768;

/// Sanitize dimension value
pub fn sanitize_dimension(value: Option<u32>) -> u32 {
    value.unwrap_or(0).min(MAX_DIMENSION)
}

/// Check if a path is strictly inside a root directory
pub fn is_path_inside(root: &Path, target: &Path) -> bool {
    let root_canon = fs::canonicalize(root).ok();
    let target_canon = fs::canonicalize(target).ok();

    match (root_canon.as_ref(), target_canon.as_ref()) {
        (Some(root), Some(target)) => {
            target.starts_with(root) && target != root
        }
        _ => false,
    }
}

/// Validate a single frame path against staged root
pub fn validate_frame_path(png_path: &str, staged_root: &Path) -> Result<PathBuf, String> {
    let path = PathBuf::from(png_path);

    if path.as_os_str().is_empty() || png_path.len() > 4096 {
        return Err("Invalid path length".to_string());
    }
    if png_path.contains('\0') {
        return Err("Null byte in path".to_string());
    }

    let canonical = fs::canonicalize(&path)
        .map_err(|e| format!("Cannot canonicalize path: {}", e))?;

    if !is_path_inside(staged_root, &canonical) {
        return Err("Path is not inside staged directory".to_string());
    }

    if !canonical.exists() {
        return Err("File does not exist".to_string());
    }

    if !canonical.is_file() {
        return Err("Path is not a file".to_string());
    }

    Ok(canonical)
}

/// Validate frame list from renderer against staged root
pub fn validate_frame_list(
    frames: Vec<RawFrame>,
    staged_root: &Path,
) -> Result<Vec<ValidatedFrame>, ValidateError> {
    if frames.is_empty() {
        return Err(ValidateError::NoFrames);
    }
    if frames.len() > 100_000 {
        return Err(ValidateError::TooManyFrames);
    }

    let mut validated = Vec::with_capacity(frames.len());

    for (i, frame) in frames.into_iter().enumerate() {
        let canonical_path = validate_frame_path(&frame.png_path, staged_root)
            .map_err(|e| ValidateError::FrameValidationFailed {
                index: i,
                reason: e,
            })?;

        validated.push(ValidatedFrame {
            index: i,
            // Generate safe filename
            name: format!("frame{:04}.png", i + 1),
            png_path: canonical_path.to_string_lossy().to_string(),
            width: sanitize_dimension(frame.width),
            height: sanitize_dimension(frame.height),
        });
    }

    Ok(validated)
}

/// Get staged root path
pub fn get_staged_root() -> PathBuf {
    std::env::temp_dir().join("ddsreel-decoded-none")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::File;
    use tempfile::TempDir;

    #[test]
    fn test_sanitize_dimension() {
        assert_eq!(sanitize_dimension(None), 0);
        assert_eq!(sanitize_dimension(Some(1920)), 1920);
        assert_eq!(sanitize_dimension(Some(50000)), 32768);
    }

    #[test]
    fn test_validate_frame_list_empty() {
        let temp = TempDir::new().unwrap();
        let result = validate_frame_list(vec![], temp.path());
        assert!(matches!(result, Err(ValidateError::NoFrames)));
    }

    #[test]
    fn test_validate_frame_list_too_large() {
        let temp = TempDir::new().unwrap();
        let frames: Vec<RawFrame> = (0..100_001).map(|i| RawFrame {
            index: i,
            name: format!("frame{}.dds", i),
            png_path: temp.path().join("frame.png").to_string_lossy().to_string(),
            width: Some(1920),
            height: Some(1080),
        }).collect();
        let result = validate_frame_list(frames, temp.path());
        assert!(matches!(result, Err(ValidateError::TooManyFrames)));
    }

    #[test]
    fn test_is_path_inside() {
        let temp = TempDir::new().unwrap();
        let root = temp.path();
        let inside = root.join("subdir").join("file.txt");
        let outside = PathBuf::from("/etc/passwd");

        // Create the inside path
        fs::create_dir_all(inside.parent().unwrap()).unwrap();
        File::create(&inside).unwrap();

        assert!(is_path_inside(root, &inside));
        assert!(!is_path_inside(root, &outside));
    }
}