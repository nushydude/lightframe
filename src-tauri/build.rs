fn main() {
    #[cfg(target_env = "msvc")]
    {
        // Embed the Common Controls v6 dependency so `cargo test` lib harnesses on Windows
        // resolve `comctl32.dll` v6 entry points imported by `tauri-plugin-dialog` / `rfd`.
        println!(
            "cargo:rustc-link-arg=/MANIFESTDEPENDENCY:type='win32' name='Microsoft.Windows.Common-Controls' version='6.0.0.0' processorArchitecture='*' publicKeyToken='6595b64144ccf1df' language='*'"
        );
    }
    tauri_build::build()
}
