#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(
            tauri_plugin_log::Builder::default()
                .level(log::LevelFilter::Info)
                .build(),
        )
        .setup(|app| {
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Debug)
                        .build(),
                )?;
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            // DDS operations
            dds_load_folder,
            dds_select_folder,
            // Export operations
            export_mp4_cmd,
            export_gif_cmd,
            // Utility
            get_app_version,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_app_handle, _event| {});
}

// ============================================================================
// DDS Commands
// ============================================================================

#[tauri::command]
async fn dds_load_folder(
    app_handle: tauri::AppHandle,
    folder_path: String,
) -> Result<serde_json::Value, String> {
    use dda::{load_folder, LoadFolderResult};
    use tauri::Manager;

    // Decode PNGs into the app data dir (stable path, no 8.3 short-name issues).
    let base_temp = app_handle
        .path()
        .app_data_dir()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default();
    let base_temp_ref = if base_temp.is_empty() { None } else { Some(base_temp.as_str()) };

    match load_folder(&folder_path, base_temp_ref).await {
        Ok(result) => {
            Ok(serde_json::json!({
                "ok": true,
                "temp_dir": result.temp_dir,
                "frames": result.frames,
                "error": result.error,
            }))
        }
        Err(e) => {
            let result = LoadFolderResult {
                ok: false,
                temp_dir: None,
                frames: None,
                error: Some(e.to_string()),
            };
            Ok(serde_json::to_value(result).unwrap())
        }
    }
}

#[tauri::command]
async fn dds_select_folder(app_handle: tauri::AppHandle) -> Result<serde_json::Value, String> {
    use tauri_plugin_dialog::DialogExt;

    let (tx, rx) = tokio::sync::oneshot::channel();
    app_handle
        .dialog()
        .file()
        .set_title("Select a folder of .dds frames")
        .pick_folder(move |path| {
            let _ = tx.send(path);
        });

    match rx.await {
        Ok(Some(path)) => Ok(serde_json::json!({
            "ok": true,
            "path": path.to_string(),
        })),
        Ok(None) => Ok(serde_json::json!({
            "ok": false,
            "cancelled": true,
        })),
        Err(_) => Ok(serde_json::json!({
            "ok": false,
            "error": "Dialog failed",
        })),
    }
}

// ============================================================================
// Export Commands
// ============================================================================

#[tauri::command]
async fn export_mp4_cmd(
    app_handle: tauri::AppHandle,
    frames: Vec<String>,
    output_path: String,
    fps: i32,
    rotate: i32,
) -> Result<encode::ExportResult, String> {
    use encode::{export_mp4, ExportParams, ExportFormat};

    let resolved = match resolve_output_path(&app_handle, output_path, "Export MP4", "mp4").await {
        Ok(p) => p,
        Err(_) => {
            return Ok(encode::ExportResult {
                ok: false,
                output: None,
                error: Some("Export cancelled".to_string()),
            })
        }
    };

    let params = ExportParams {
        frames,
        output: resolved,
        fps,
        rotation: rotate,
        format: ExportFormat::Mp4,
    };
    Ok(export_mp4(params).await)
}

#[tauri::command]
async fn export_gif_cmd(
    app_handle: tauri::AppHandle,
    frames: Vec<String>,
    output_path: String,
    fps: i32,
    rotate: i32,
) -> Result<encode::ExportResult, String> {
    use encode::{export_gif, ExportParams, ExportFormat};

    let resolved = match resolve_output_path(&app_handle, output_path, "Export GIF", "gif").await {
        Ok(p) => p,
        Err(_) => {
            return Ok(encode::ExportResult {
                ok: false,
                output: None,
                error: Some("Export cancelled".to_string()),
            })
        }
    };

    let params = ExportParams {
        frames,
        output: resolved,
        fps,
        rotation: rotate,
        format: ExportFormat::Gif,
    };
    Ok(export_gif(params).await)
}

/// Show a save dialog when the frontend did not supply an output path.
/// Returns Err when the user cancels the dialog.
async fn resolve_output_path(
    app_handle: &tauri::AppHandle,
    output_path: String,
    title: &str,
    extension: &str,
) -> Result<String, ()> {
    use tauri_plugin_dialog::DialogExt;

    if !output_path.trim().is_empty() {
        return Ok(output_path);
    }

    let (tx, rx) = tokio::sync::oneshot::channel();
    app_handle
        .dialog()
        .file()
        .set_title(title)
        .add_filter(extension.to_uppercase(), &[extension])
        .save_file(move |path| {
            let _ = tx.send(path);
        });

    match rx.await {
        Ok(Some(path)) => Ok(path.to_string()),
        _ => Err(()),
    }
}

// ============================================================================
// Utility Commands
// ============================================================================

#[tauri::command]
fn get_app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}
