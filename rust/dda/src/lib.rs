use std::path::{Path, PathBuf};
use std::sync::Arc;
use ddsfile::Dds;
use image_dds::image_from_dds;
use image::{DynamicImage, ImageFormat, ImageBuffer, Rgba};
use tempfile::TempDir;
use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Errors that can occur during DDS decoding
#[derive(Error, Debug, Serialize)]
#[serde(tag = "type", content = "message")]
pub enum DdaError {
    #[error("Failed to read directory: {0}")]
    Io(String),
    #[error("No .dds files found in folder")]
    NoDdsFiles,
    #[error("Failed to decode DDS frame: {0}")]
    DecodeFailed(String),
    #[error("Failed to write PNG output: {0}")]
    PngWriteFailed(String),
    #[error("Failed to create temp directory: {0}")]
    TempDirFailed(String),
    #[error("No frames could be decoded")]
    NoFramesDecoded,
}

impl From<DdaError> for String {
    fn from(err: DdaError) -> Self {
        err.to_string()
    }
}

/// Information about a decoded frame
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FrameInfo {
    pub index: usize,
    pub name: String,
    pub path: String,          // absolute path to the decoded PNG
    pub width: u32,
    pub height: u32,
}

/// Result of loading a folder of DDS frames
#[derive(Debug, Serialize, Deserialize)]
pub struct LoadFolderResult {
    pub ok: bool,
    pub frames: Option<Vec<FrameInfo>>,
    pub temp_dir: Option<String>,  // base directory where PNGs were written
    pub error: Option<String>,
}

/// Natural sort for frame filenames (frame10 after frame9)
mod natural_sort {
    use std::cmp::Ordering;
    use std::path::Path;

    pub fn compare(a: &Path, b: &Path) -> Ordering {
        let a = a.file_name().and_then(|s| s.to_str()).unwrap_or("");
        let b = b.file_name().and_then(|s| s.to_str()).unwrap_or("");
        let mut a_chars = a.chars().peekable();
        let mut b_chars = b.chars().peekable();

        while a_chars.peek().is_some() && b_chars.peek().is_some() {
            let a_is_digit = a_chars.peek().map(|c| c.is_ascii_digit()).unwrap_or(false);
            let b_is_digit = b_chars.peek().map(|c| c.is_ascii_digit()).unwrap_or(false);

            if a_is_digit && b_is_digit {
                let mut a_num = String::new();
                let mut b_num = String::new();
                while let Some(c) = a_chars.next_if(|c| c.is_ascii_digit()) {
                    a_num.push(c);
                }
                while let Some(c) = b_chars.next_if(|c| c.is_ascii_digit()) {
                    b_num.push(c);
                }
                let a_val: usize = a_num.parse().unwrap_or(0);
                let b_val: usize = b_num.parse().unwrap_or(0);
                match a_val.cmp(&b_val) {
                    Ordering::Equal => continue,
                    other => return other,
                }
            } else if a_is_digit {
                return Ordering::Less;
            } else if b_is_digit {
                return Ordering::Greater;
            } else {
                let a_c = a_chars.next().unwrap();
                let b_c = b_chars.next().unwrap();
                match a_c.cmp(&b_c) {
                    Ordering::Equal => continue,
                    other => return other,
                }
            }
        }
        a.len().cmp(&b.len())
    }
}

/// Load all .dds files from a folder, decode to PNG, return frame info.
/// If `base_temp_dir` is provided, creates a unique subdirectory there instead of using system temp.
pub async fn load_folder(
    folder: &str,
    base_temp_dir: Option<&str>,
) -> Result<LoadFolderResult, DdaError> {
    let path = Path::new(folder);
    if !path.exists() || !path.is_dir() {
        return Err(DdaError::Io(format!("Folder does not exist: {}", folder)));
    }

    // Collect .dds files (case-insensitive)
    let mut entries: Vec<PathBuf> = std::fs::read_dir(path)
        .map_err(|e| DdaError::Io(e.to_string()))?
        .filter_map(|e| e.ok())
        .map(|e| e.path())
        .filter(|p| {
            p.extension()
                .and_then(|e| e.to_str())
                .map(|e| e.eq_ignore_ascii_case("dds"))
                .unwrap_or(false)
        })
        .collect();

    if entries.is_empty() {
        return Err(DdaError::NoDdsFiles);
    }

    // Natural sort
    entries.sort_by(|a, b| natural_sort::compare(a, b));

    // Create temp directory for PNG outputs
    let temp_dir_path = if let Some(base) = base_temp_dir {
        let base_path = Path::new(base);
        // Create app-specific subdirectory under base_temp_dir
        let app_temp = base_path.join("DDSReel").join(format!("decode-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&app_temp)
            .map_err(|e| DdaError::TempDirFailed(e.to_string()))?;
        app_temp
    } else {
        // Fallback to system temp (original behavior)
        let temp_dir = TempDir::new().map_err(|e| DdaError::TempDirFailed(e.to_string()))?;
        let temp_path = temp_dir.path().to_path_buf();
        std::mem::forget(temp_dir); // leak so it persists
        temp_path
    };

    let temp_dir_str = temp_dir_path.to_string_lossy().to_string();

    // Process files concurrently (up to 4 at a time)
    const MAX_CONCURRENT: usize = 4;
    let semaphore = Arc::new(tokio::sync::Semaphore::new(MAX_CONCURRENT));

    let mut tasks = Vec::new();
    for (i, entry) in entries.into_iter().enumerate() {
        let semaphore = semaphore.clone();
        let temp_path = temp_dir_path.clone();
        let name = entry.file_name().unwrap().to_string_lossy().to_string();

        let task = tokio::spawn(async move {
            let _permit = semaphore.acquire().await.unwrap();
            let png_filename = format!("{:04}.png", i);
            let png_path = temp_path.join(&png_filename);

            match decode_dds_to_png(&entry, &png_path).await {
                Ok((width, height)) => Ok(FrameInfo {
                    index: i,
                    name,
                    path: png_path.to_string_lossy().to_string(),
                    width,
                    height,
                }),
                Err(e) => Err(DdaError::DecodeFailed(e.to_string())),
            }
        });
        tasks.push(task);
    }

    let mut frames = Vec::new();
    for task in tasks {
        match task.await {
            Ok(Ok(frame)) => frames.push(frame),
            Ok(Err(e)) => return Err(e),
            Err(e) => return Err(DdaError::Io(format!("Task join error: {}", e))),
        }
    }

    if frames.is_empty() {
        // Clean up empty temp dir if we created it
        if base_temp_dir.is_some() {
            let _ = std::fs::remove_dir_all(&temp_dir_path);
        }
        return Err(DdaError::NoFramesDecoded);
    }

    Ok(LoadFolderResult {
        ok: true,
        frames: Some(frames),
        temp_dir: Some(temp_dir_str),
        error: None,
    })
}

async fn decode_dds_to_png(dds_path: &Path, png_path: &Path) -> Result<(u32, u32), anyhow::Error> {
    // Read and parse DDS file
    let dds_data = std::fs::read(dds_path)
        .map_err(|e| anyhow::anyhow!("Failed to read DDS file: {}", e))?;

    let dds = Dds::read(&dds_data[..])
        .map_err(|e| anyhow::anyhow!("DDS parse error: {}", e))?;

    // Decode mipmap level 0 (base image) - returns ImageBuffer<Rgba<u8>, Vec<u8>>
    let rgba_image: ImageBuffer<Rgba<u8>, Vec<u8>> = image_from_dds(&dds, 0)
        .map_err(|e| anyhow::anyhow!("DDS decode error: {}", e))?;

    let width = rgba_image.width();
    let height = rgba_image.height();

    // Convert to DynamicImage for PNG saving
    let dynamic_image = DynamicImage::ImageRgba8(rgba_image);

    // Save as PNG
    dynamic_image.save_with_format(png_path, ImageFormat::Png)
        .map_err(|e| anyhow::anyhow!("PNG write error: {}", e))?;

    Ok((width, height))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[tokio::test]
    async fn test_natural_sort() {
        let a = Path::new("frame10.dds");
        let b = Path::new("frame2.dds");
        assert_eq!(natural_sort::compare(a, b), std::cmp::Ordering::Greater);

        let a = Path::new("frame2.dds");
        let b = Path::new("frame10.dds");
        assert_eq!(natural_sort::compare(a, b), std::cmp::Ordering::Less);
    }

    #[tokio::test]
    async fn test_load_folder_empty() {
        let temp = TempDir::new().unwrap();
        let result = load_folder(temp.path().to_str().unwrap(), None).await;
        assert!(matches!(result, Err(DdaError::NoDdsFiles)));
    }

    #[tokio::test]
    async fn test_load_folder_with_base_temp() {
        let temp = TempDir::new().unwrap();
        let result = load_folder(temp.path().to_str().unwrap(), Some(temp.path().to_str().unwrap())).await;
        assert!(matches!(result, Err(DdaError::NoDdsFiles)));
    }
}