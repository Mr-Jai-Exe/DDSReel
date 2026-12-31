fn main() {
    tauri_build::build();
    
    // Cargo-dist metadata
    println!("cargo:metadata=CARGO_DIST_VERSION={}", env!("CARGO_PKG_VERSION"));
}